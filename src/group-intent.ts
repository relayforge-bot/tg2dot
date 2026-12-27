import {getGroupPolicy,allowed,type Policy} from './group-policy.ts';
import {getInstallation,type Env} from './db.ts';
import {decisionProviders,evaluateDecision,type DecisionProvider} from './decision-provider.ts';
import {extractSummary,redactDecisionText,MAX_HISTORY_CHARS,LONG_MESSAGE_CHARS,MAX_SUMMARY_CHARS} from './group-context.ts';
import {sendOwnerMessage,type Options} from './outbound.ts';
export type IntentMode='off'|'on'|'test';
const THRESHOLD=.9, FAILURE_LIMIT=12;

export async function configureIntent(env:Env,chat:number,owner:number,id:number,mode:IntentMode){
 const p=await getGroupPolicy(env.DB,chat),inst=await getInstallation(env.DB);
 if(!p||p.mode==='off'||inst?.state!=='active'||inst.owner_chat_id!==owner||id<=p.last_command_message_id)return false;
 const r=await env.DB.prepare("UPDATE group_policies SET intent_mode=?,intent_since=?,last_command_message_id=? WHERE chat_id=? AND revision=? AND last_command_message_id<? AND mode!='off'")
 .bind(mode,id,id,chat,p.revision,id).run();
 return r.meta.changes===1;
}
type Candidate={chat:number;thread:number;id:number;sender:number;current:string};
type Row={message_id:number;sender_id:number;is_bot:number;text:string;summary:string|null};
const clip=(s:string,n:number)=>s.slice(0,n).replace(/[\uD800-\uDBFF]$/,'');
async function decisionState(env:Env,p:Policy,c:Candidate){
 const ownBot=(await getInstallation(env.DB))?.bot_id;
 const members=new Map<number,number>([[c.sender,1]]);
 const rows=p.context_n>0&&p.context_since<c.id?(await env.DB.prepare('SELECT message_id,sender_id,is_bot,text,summary FROM group_history WHERE chat_id=? AND thread_id=? AND message_id>? AND message_id<? AND message_date>=COALESCE((SELECT join_date FROM group_onboarding WHERE chat_id=?),0) ORDER BY message_id DESC LIMIT ?')
 .bind(c.chat,c.thread,p.context_since,c.id,c.chat,p.context_n).all<Row>()).results:[];
 let size=0;const lines:string[]=[];
 for(const row of rows){
  if(!members.has(row.sender_id))members.set(row.sender_id,members.size+1);
  const long=Array.from(row.text).length>LONG_MESSAGE_CHARS;
  const body=redactDecisionText(long?clip(row.summary??extractSummary(row.text),MAX_SUMMARY_CHARS):row.text).replace(/\s+/gu,' ').trim();
  const line=(row.is_bot?(row.sender_id===ownBot?'Dot':'Bot '+members.get(row.sender_id)):'成员'+members.get(row.sender_id))+': '+body;
  if(size+line.length+(lines.length?1:0)>MAX_HISTORY_CHARS)break;
  lines.push(line);size+=line.length+(lines.length>1?1:0);
 }
 return 'Previous group messages:\n'+lines.reverse().join('\n')+'\nLatest message:\n成员1: '+clip(redactDecisionText(c.current),2000);
}
function chain(env:Env,p:Policy):{provider:DecisionProvider;licensed:boolean}[]{
 const ids=[env.DECISION_PRIMARY_PROVIDER??'jev',env.DECISION_FALLBACK_PROVIDER??'perplexity'];
 const picks=[];const seen=new Set<string>();
 for(const id of ids){
  if(seen.has(id))continue;seen.add(id);
  const provider=decisionProviders.find(x=>x.id===id);if(!provider)continue;
  // Free NIM is for internal evaluation only. Operational mode requires a separately entitled key.
  const licensed=provider.key==='NVIDIA_NIM_API_KEY'&&p.intent_mode!=='test';
  if(licensed&&!env.NVIDIA_NIM_PRODUCTION_API_KEY)continue;
  picks.push({provider,licensed});
 }
 return picks;
}
function alert(env:Env,ctx:ExecutionContext,key:string,text:string,opts:Options){
 ctx.waitUntil(sendOwnerMessage(env.DB,env.TELEGRAM_BOT_TOKEN,key,'general',{text},opts).catch(()=>{}));
}
async function providerHealth(env:Env,ctx:ExecutionContext,provider:string,error:string|undefined,opts:Options){
 if(error===undefined){await env.DB.prepare('UPDATE decision_provider_health SET critical_error=NULL WHERE provider=?').bind(provider).run();return;}
 const critical=error==='HTTP 402'?'balance':error==='HTTP 401'||error==='HTTP 403'||error==='key not configured'?'key':null;
 if(!critical)return;
 const row=await env.DB.prepare(`INSERT INTO decision_provider_health(provider,critical_error,error_epoch) VALUES(?,?,1)
 ON CONFLICT(provider) DO UPDATE SET error_epoch=CASE WHEN critical_error IS NOT excluded.critical_error THEN error_epoch+1 ELSE error_epoch END,critical_error=excluded.critical_error
 RETURNING error_epoch`).bind(provider,critical).first<{error_epoch:number}>();
 if(row)alert(env,ctx,'decision-'+provider+'-'+critical+'-'+row.error_epoch,'决策模型 '+provider+'：'+(critical==='balance'?'余额不足':'Key 失效、缺失或无权限')+'，请检查。',opts);
}
async function chainHealth(env:Env,ctx:ExecutionContext,ok:boolean,opts:Options){
 const r=await env.DB.prepare(`INSERT INTO decision_health(id,consecutive_failures,successful_jobs,failed_jobs,failure_epoch)
 VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
 failure_epoch=CASE WHEN excluded.failed_jobs=1 AND consecutive_failures=0 THEN failure_epoch+1 ELSE failure_epoch END,
 consecutive_failures=CASE WHEN excluded.successful_jobs=1 THEN 0 ELSE consecutive_failures+1 END,
 successful_jobs=successful_jobs+excluded.successful_jobs,failed_jobs=failed_jobs+excluded.failed_jobs
 RETURNING consecutive_failures,failure_epoch`).bind(ok?0:1,ok?1:0,ok?0:1,ok?0:1).first<{consecutive_failures:number;failure_epoch:number}>();
 if(r&&r.consecutive_failures>=FAILURE_LIMIT)
  alert(env,ctx,'decision-chain-'+r.failure_epoch,'决策模型连续失败 12 次，自动回复已跳过，@ 和直接回复正常。',opts);
}
export async function decideGroupIntent(env:Env,ctx:ExecutionContext,p:Policy,c:Candidate,owner:number,opts:Options):Promise<boolean>{
 if(p.intent_mode==='off'||p.intent_since>=c.id||!allowed(p,c.sender,owner))return false;
 const guard=async()=>{
  const latest=await getGroupPolicy(env.DB,c.chat);
  return !!latest&&latest.revision===p.revision&&latest.intent_mode===p.intent_mode&&latest.intent_since===p.intent_since&&
    latest.context_n===p.context_n&&latest.context_since===p.context_since&&allowed(latest,c.sender,owner);
 };
 const db=env.DB;
 const claimed=await db.prepare(`INSERT OR IGNORE INTO decision_attempts(chat_id,message_id,revision,intent_since,context_n,context_since)
 SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM group_policies WHERE chat_id=? AND revision=? AND intent_since=? AND intent_mode=? AND context_n=? AND context_since=? AND mode!='off')`)
 .bind(c.chat,c.id,p.revision,p.intent_since,p.context_n,p.context_since,c.chat,p.revision,p.intent_since,p.intent_mode,p.context_n,p.context_since).run();
 if(claimed.meta.changes!==1){
  const old=await db.prepare('SELECT result,revision,intent_since,context_n,context_since FROM decision_attempts WHERE chat_id=? AND message_id=?').bind(c.chat,c.id).first<{result:string;revision:number;intent_since:number;context_n:number;context_since:number}>();
  return old?.result==='reply'&&old.revision===p.revision&&old.intent_since===p.intent_since&&old.context_n===p.context_n&&old.context_since===p.context_since&&await guard();
 }
 let answered=false,wake=false;
 const state=await decisionState(env,p,c);
 for(const {provider,licensed} of chain(env,p)){
  if(!await guard())break;
  const result=await evaluateDecision(env,provider,state,licensed);
  if('score' in result&&typeof result.score==='number'){
   await providerHealth(env,ctx,provider.id,undefined,opts).catch(()=>{});
   answered=true;wake=result.score>=THRESHOLD;break;
  }
  await providerHealth(env,ctx,provider.id,'error' in result?result.error:'invalid score',opts).catch(()=>{});
 }
 const valid=await guard();
 if(valid)await chainHealth(env,ctx,answered,opts).catch(()=>{});
 const result=valid&&answered&&wake?'reply':'ignore';
 await db.prepare("UPDATE decision_attempts SET result=? WHERE chat_id=? AND message_id=? AND result='pending'").bind(result,c.chat,c.id).run();
 return result==='reply';
}
export async function intentStatus(env:Env){
 const health=await env.DB.prepare('SELECT consecutive_failures,successful_jobs,failed_jobs FROM decision_health WHERE id=1').first();
 return {decision_health:health??{consecutive_failures:0,successful_jobs:0,failed_jobs:0},decision_configured:!!env.TYPESAFE_API_KEY,decision_trial_fallback_configured:!!env.NVIDIA_NIM_API_KEY,decision_licensed_fallback_configured:!!env.NVIDIA_NIM_PRODUCTION_API_KEY};
}
