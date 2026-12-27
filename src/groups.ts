import {configureIntent,decideGroupIntent,type IntentMode} from './group-intent.ts';
import { configureContext, recordGroupHistory, readGroupHistory, MAX_HISTORY_MESSAGES } from './group-context.ts';
import { prepareGroupPhoto,downloadAttachment } from './media.ts';
import { claimNextForTopic, getInstallation, getMessageByEventId, getSubscription, markMessageRead, sha256Hex, type Env,type AttachmentMeta,type InstallationRow } from './db.ts';
import { allowed, authorizedGroupRoute, changeGroupPolicy, configureBotConversation, stopGroupWork, getGroupPolicy, getGroupRoute, groupModes, type GroupMode, type Policy } from './group-policy.ts';
import { deliverMessageEvent } from './events.ts';
import { destination, pulseTyping, requireValid, sendOnce, updateResponseStatusForRoute, validText, type Options } from './outbound.ts';
import { botIdFromToken, callTelegramApi, TelegramApiError } from './telegram.ts';

type Actor={id:number;is_bot:boolean;username?:string};
type ImageFile=Omit<AttachmentMeta,'type'>;
type ImageSource={photo?:ImageFile[];document?:ImageFile};
interface GroupMessage extends ImageSource { message_id:number;date:number;chat:{id:number;type:string};from?:Actor; text?:string;caption?:string;entities?:{type:string;offset:number;length:number}[];caption_entities?:GroupMessage['entities'];message_thread_id?:number;reply_to_message?:Partial<GroupMessage> }
const imageLimit=5*1024*1024;
function groupPhoto(m:ImageSource):AttachmentMeta|undefined {
 const valid=(f:ImageFile)=>typeof f?.file_id==='string'&&f.file_id.length>0&&f.file_id.length<=1024&&(f.file_size===undefined||(Number.isSafeInteger(f.file_size)&&f.file_size>=0&&f.file_size<=imageLimit));
 const photo=Array.isArray(m.photo)?m.photo.filter(valid).sort((a,b)=>(b.width??0)*(b.height??0)-(a.width??0)*(a.height??0))[0]:undefined;
 const f=photo??(m.document&&['image/png','image/jpeg','image/webp'].includes(m.document.mime_type??'')&&valid(m.document)?m.document:undefined);
 return f?{type:photo?'photo':'document',file_id:f.file_id,file_size:f.file_size,width:f.width,height:f.height}:undefined;
}

const ack=()=>new Response(null,{status:200});
export interface GroupMembership {
 chat:{id:number;type:string};from?:Actor;date:number;
 old_chat_member?:{status:string;user?:Actor;is_member?:boolean};
 new_chat_member?:{status:string;user?:Actor;is_member?:boolean};
}
const dataNotice='启用上下文或自动回复前，请征得群员同意。历史图片按需读取；Jev/NIM 仅处理文字，NIM 仅测试，可能留存。';
const noticeSent=async(env:Env,chat:number)=>!!(await env.DB.prepare('SELECT notice_sent FROM group_onboarding WHERE chat_id=?').bind(chat).first<{notice_sent:number}>())?.notice_sent;
const markNotice=async(env:Env,chat:number)=>env.DB.prepare('INSERT INTO group_onboarding(chat_id,notice_sent) VALUES(?,1) ON CONFLICT(chat_id) DO UPDATE SET notice_sent=1').bind(chat).run();
async function activateJoinedGroup(env:Env,chat:number,joinedAt:number,updateId:number,opts:Options) {
 const change=await env.DB.prepare(`INSERT INTO group_policies(chat_id,mode,last_command_message_id,updated_at)
 SELECT ?,'public',0,? WHERE EXISTS(SELECT 1 FROM group_onboarding WHERE chat_id=? AND join_update_id=?)
 ON CONFLICT(chat_id) DO UPDATE SET mode='public',context_n=0,context_since=0,intent_mode='off',intent_since=0,bot_remaining=0,bot_epoch=0,stop_since=0,
 revision=group_policies.revision+1,updated_at=excluded.updated_at
 RETURNING revision,last_command_message_id`).bind(chat,joinedAt,chat,updateId).first<{revision:number;last_command_message_id:number}>();
 if(change){
  const shown=await noticeSent(env,chat);
  const text='群聊模式：public\n历史上下文：20 条\n自动回复：已开启'+(shown?'':'\n'+dataNotice);
  try{
   await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{chat_id:chat,text},opts);
   await env.DB.prepare('UPDATE group_onboarding SET notice_sent=1 WHERE chat_id=? AND join_update_id=?').bind(chat,updateId).run();
   const r=await env.DB.prepare(`UPDATE group_policies SET context_n=20,context_since=1,intent_mode='test',intent_since=1
    WHERE chat_id=? AND mode='public' AND revision=? AND last_command_message_id=? AND updated_at=?
    AND EXISTS(SELECT 1 FROM group_onboarding WHERE chat_id=? AND join_update_id=? AND notice_sent=1)`)
    .bind(chat,change.revision,change.last_command_message_id,joinedAt,chat,updateId).run();
   if(r.meta.changes!==1)await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{chat_id:chat,text:'默认上下文和自动回复未生效'},opts).catch(()=>{});
  }catch{}
 }
 await registerOwnerGroupMenu(env,chat,opts).catch(()=>{});
}
export async function handleGroupJoin(env:Env,ctx:ExecutionContext,u:GroupMembership,updateId:number,opts:Options={}){
 const now=(opts.now??Date.now)(),chat=u?.chat?.id;
 if(!['group','supergroup'].includes(u?.chat?.type)||!Number.isSafeInteger(chat)||chat>=0||!human(u.from)||
   !Number.isSafeInteger(u.date)||u.date<=0||now-u.date*1000>300000||u.date*1000-now>60000)return ack();
 const inst=await getInstallation(env.DB);
 if(inst?.state!=='active'||!inst.webhook_active||inst.owner_chat_id!==u.from.id||inst.bot_id!==botIdFromToken(env.TELEGRAM_BOT_TOKEN))return ack();
 const old=u.old_chat_member,next=u.new_chat_member;
 if(!old||!next||old.user?.id!==inst.bot_id||next.user?.id!==inst.bot_id||old.user.is_bot!==true||next.user.is_bot!==true)return ack();
 const absent=old.status==='left'||old.status==='kicked'||(old.status==='restricted'&&old.is_member===false);
 const joined=next.status==='member'||next.status==='administrator'||(next.status==='restricted'&&next.is_member===true);
 if(!absent||!joined)return ack();
 const r=await env.DB.prepare(`INSERT INTO group_onboarding(chat_id,join_date,join_update_id,notice_sent) VALUES(?,?,?,0)
 ON CONFLICT(chat_id) DO UPDATE SET join_date=excluded.join_date,join_update_id=excluded.join_update_id
 WHERE excluded.join_date>join_date OR (excluded.join_date=join_date AND excluded.join_update_id>join_update_id)`).bind(chat,u.date,updateId).run();
 if(r.meta.changes===1)ctx.waitUntil(activateJoinedGroup(env,chat,u.date*1000,updateId,opts).catch(()=>{}));
 return ack();
}

const intentLabel=(mode:IntentMode|undefined)=>mode==='test'?'on':mode==='on'?'production':'off';
const blockedKeys=['forward_origin','forward_date','forward_from','forward_from_chat','forward_sender_name','is_automatic_forward','external_reply','business_connection_id','edit_date','sender_chat','via_bot'];
function actor(a:Actor|undefined):a is Actor {return !!a && typeof a.is_bot==='boolean' && Number.isSafeInteger(a.id)&&a.id>0;}
function human(a:Actor|undefined):a is Actor {return actor(a)&&a.is_bot===false;}
function question(text:string, entities:GroupMessage['entities'], username:string) {
  // Explicitly addressed command works while Telegram's group privacy mode remains enabled.
  const command=text.match(/^\/ask@([A-Za-z0-9_]+)\s+([\s\S]+)$/i);
  if(command) return command[1]!.toLowerCase()===username?command[2]!.trim():'';
  if(text.startsWith('/')) return '';
  if(!Array.isArray(entities)) return '';
  const mention=entities.find(e=>e.type==='mention' && Number.isSafeInteger(e.offset)&&e.offset>=0&&Number.isSafeInteger(e.length)&&e.length>0&&e.offset+e.length<=text.length&&text.slice(e.offset,e.offset+e.length).toLowerCase()==='@'+username);
  return mention?(text.slice(0,mention.offset)+' '+text.slice(mention.offset+mention.length)).trim():'';
}
async function commandReply(env:Env,m:GroupMessage,text:string,opts:Options) {
  await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{...destination(m.chat.id,m.message_thread_id??null),text,reply_parameters:{message_id:m.message_id,allow_sending_without_reply:false}},opts).catch(()=>{});
}
export async function handleGroupUpdate(env:Env,ctx:ExecutionContext,m:GroupMessage,updateId:number,opts:Options={}) {
  const db=env.DB,token=env.TELEGRAM_BOT_TOKEN, now=(opts.now??Date.now)();
  if(!['group','supergroup'].includes(m.chat?.type)||!Number.isSafeInteger(m.chat.id)||m.chat.id>=0||!actor(m.from)||!Number.isSafeInteger(m.message_id)||m.message_id<=0||!Number.isSafeInteger(m.date)||m.date<=0||m.date>8640000000000||(m.text!=null&&typeof m.text!=='string')||(m.caption!=null&&typeof m.caption!=='string')||blockedKeys.some(k=>k in m)||(m.message_thread_id!=null&&(!Number.isSafeInteger(m.message_thread_id)||m.message_thread_id<=0))) return ack();
  const inst=await getInstallation(db);
  if(inst?.state!=='active'||!inst.owner_chat_id||inst.bot_id!==botIdFromToken(token)||!inst.bot_username||!inst.webhook_active) return ack();
  const currentPhoto=groupPhoto(m);
  if(typeof m.text!=='string'&&!currentPhoto)return ack();
  const username=inst.bot_username.toLowerCase(), text=m.text??m.caption??'', sender=m.from.id, chat=m.chat.id;
  const entities=m.text!=null?m.entities:m.caption_entities;
  const replied=m.reply_to_message;
  const directReply=!!(replied?.from?.is_bot===true&&replied.from.id===inst.bot_id&&replied.chat?.id===chat&&Number.isSafeInteger(replied.message_id)&&replied.message_id!>0&&(replied.message_thread_id??0)===(m.message_thread_id??0));
  if(m.from.is_bot){
    if(sender===inst.bot_id)return ack();
    const policy=await getGroupPolicy(db,chat);
    const botUsername=typeof m.from.username==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(m.from.username)?m.from.username:undefined;
    if(policy&&policy.context_n>0&&policy.mode!=='off'&&m.date>=Math.floor(policy.updated_at/1000)&&m.message_id>policy.context_since)
      await recordGroupHistory(env,chat,m.message_thread_id??0,m.message_id,sender,m.date,text,true,currentPhoto,botUsername).catch(()=>{});
    if(!policy||policy.mode==='off'||!policy.bot_epoch||m.message_id<=policy.bot_epoch||m.message_id<=policy.stop_since||currentPhoto||m.date<Math.floor(policy.updated_at/1000)||now-m.date*1000>300000||m.date*1000-now>60000||('quote' in m&&!directReply))return ack();
    const q=question(text,entities,username)||(directReply&&!text.startsWith('/')?text.trim():'');
    if(!validText(q,2000))return ack();
    return admitGroupQuestion(env,ctx,inst,policy,m,updateId,q,0,undefined,policy.bot_epoch,opts);
  }
  if('quote' in m&&!directReply)return ack();
  const bareContext=text.match(/^\/(dotmode|dotallow|dotdeny|dotstatus|dotcontext|dotintent|dot2bot|stop|help)(?:\s+(.+?))?\s*$/i);
  const cmd=text.match(/^\/(dotmode|dotallow|dotdeny|dotstatus|dotcontext|dotintent|dot2bot|stop|help)@([A-Za-z0-9_]+)(?:\s+(.+?))?\s*$/i)
    ?? (bareContext?[bareContext[0],bareContext[1],username,bareContext[2]]:null);
  if(cmd&&!currentPhoto) {
    if(sender!==inst.owner_chat_id || cmd[2]!.toLowerCase()!==username) return ack();
    // Old commands held by Telegram should not re-enable group access after an outage.
    if(now-m.date*1000>300000||m.date*1000-now>60000) return ack();
    const name=cmd[1]!.toLowerCase(), arg=cmd[3]?.toLowerCase();
    if(name==='help') {
      ctx.waitUntil(commandReply(env,m,[
        '/dotmode off|owner|allowlist|public — 群权限',
        '/dotallow [ID] — 添加白名单',
        '/dotdeny [ID] — 移除白名单',
        '/dotstatus — 当前群设置',
        '/dotcontext N — 最近 0～999 条；0 关闭',
        '/dotintent on|off — 自动回复',
        '/dot2bot N — Bot 对话剩余次数；0 关闭',
        '/stop — 停止本群当前任务',
        '/help — 命令说明',
      ].join('\n'),opts));return ack();
    }
    if(name==='dotstatus') { const p=await getGroupPolicy(db,chat);ctx.waitUntil(commandReply(env,m,`群聊模式：${p?.mode??'off'}；历史上下文：${p?.context_n??0} 条；自动判断：${intentLabel(p?.intent_mode)}；Bot 对话：${p?.bot_remaining??0} 次。`,opts));return ack(); }
    if(name==='stop'){
      if(!arg&&await stopGroupWork(db,chat,sender,m.message_id))ctx.waitUntil(commandReply(env,m,'已停止',opts));
      return ack();
    }
    if(name==='dot2bot'){
      const p=await getGroupPolicy(db,chat);
      const say=(v:string)=>ctx.waitUntil(commandReply(env,m,v,opts));
      if(!arg){say('Bot 对话：剩余 '+(p?.bot_remaining??0)+' 次');return ack();}
      const n=/^\d+$/.test(arg)?Number(arg):-1;
      if(!Number.isSafeInteger(n)||n<0||n>999){say('请输入 0～999');return ack();}
      if(!p||p.mode==='off'){say('请先启用群聊模式');return ack();}
      if(await configureBotConversation(db,chat,sender,m.message_id,n))say(n?'Bot 对话：剩余 '+n+' 次':'Bot 对话：已关闭');
      return ack();
    }
    if(name==='dotintent') {
      const p=await getGroupPolicy(db,chat);
      const say=(v:string)=>ctx.waitUntil(commandReply(env,m,v,opts));
      if(!arg){say('自动判断：'+intentLabel(p?.intent_mode)+'。用法：/dotintent on|off。');return ack();}
      if(!['off','on','test','production'].includes(arg)){say('用法：/dotintent on|off');return ack();}
      const next:IntentMode=arg==='off'?'off':arg==='production'?'on':'test';
      if(!p||p.mode==='off'){say('请先启用群聊模式。');return ack();}
      if(p.last_command_message_id>=m.message_id)return ack();
      if(next!=='off'&&!await noticeSent(env,chat)){say('请先设置 /dotmode public');return ack();}
      if(next!=='off'&&p.intent_mode!==next){
        const notice='自动回复：已开启';
        try{await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{...destination(chat,m.message_thread_id??null),text:notice,reply_parameters:{message_id:m.message_id,allow_sending_without_reply:false}},opts);}catch{return ack();}
        if(!await configureIntent(env,chat,sender,m.message_id,next))say('设置未生效，群配置已变化。');
        return ack();
      }
      if(await configureIntent(env,chat,sender,m.message_id,next))say(next==='off'?'自动回复：已关闭':'自动回复：已开启');
      return ack();
    }
    if(name==='dotcontext') {
      const p=await getGroupPolicy(db,chat);
      const say=(v:string)=>ctx.waitUntil(commandReply(env,m,v,opts));
      if(!arg){say('历史上下文：'+(p?.context_n??0)+' 条。用法：/dotcontext 0~999。');return ack();}
      const a=arg.match(/^(\d+)(?:\s+(confirm))?$/), n=a?Number(a[1]):-1;
      if(!Number.isSafeInteger(n)||n<0||n>MAX_HISTORY_MESSAGES){say('已达到限制或参数无效：请输入 0～999。');return ack();}
      if(!p||p.mode==='off'){say('请先启用群聊模式。');return ack();}
      if(n>0&&p.context_n===0){
        if(p.last_command_message_id>=m.message_id)return ack();
        if(!await noticeSent(env,chat)){say('请先设置 /dotmode public');return ack();}
        const status='历史上下文：最多 '+n+' 条、10000 字符。';
        try{await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{...destination(chat,m.message_thread_id??null),text:status,reply_parameters:{message_id:m.message_id,allow_sending_without_reply:false}},opts);}catch{return ack();}
        if(!await configureContext(env,chat,sender,m.message_id,n))say('设置未生效，群配置已变化。');
        return ack();
      }
      if(await configureContext(env,chat,sender,m.message_id,n))say(n===0?'历史上下文已关闭，缓存已清空。':'历史上下文：最多 '+n+' 条、10000 字符。');
      return ack();
    }
    if(name==='dotmode') {
      if(!groupModes.includes(arg as GroupMode)) {ctx.waitUntil(commandReply(env,m,'用法：/dotmode@'+username+' off|owner|allowlist|public',opts));return ack();}
      const shown=await noticeSent(env,chat);
      const p=await changeGroupPolicy(db,chat,sender,m.message_id,now,arg as GroupMode);
      if(p) {
        const status='群聊模式：'+p.mode;
        if(!shown&&p.mode!=='off'){
          try{await callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{...destination(chat,m.message_thread_id??null),text:status+'\n'+dataNotice,reply_parameters:{message_id:m.message_id,allow_sending_without_reply:false}},opts);await markNotice(env,chat);}catch{}
        }else ctx.waitUntil(commandReply(env,m,status,opts));
        ctx.waitUntil(registerOwnerGroupMenu(env,chat,opts).catch(()=>{}));
      }
      return ack();
    }
    const target=arg&&/^\d+$/.test(arg)?Number(arg):(!arg&&m.reply_to_message?.chat?.id===chat&&human(m.reply_to_message.from)?m.reply_to_message.from.id:null);
    if(target==null||!Number.isSafeInteger(target)||target<=0) return ack();
    const p=await changeGroupPolicy(db,chat,sender,m.message_id,now,undefined,{id:target,add:name==='dotallow'});
    if(p) ctx.waitUntil(commandReply(env,m,`白名单已${name==='dotallow'?'添加':'移除'}该成员。`,opts));
    return ack();
  }
  const policy=await getGroupPolicy(db,chat);
  // Separate recording path: no event, NIM, queue or typing for ordinary messages.
  if(policy&&policy.context_n>0&&policy.mode!=='off'&&m.date>=Math.floor(policy.updated_at/1000)&&m.message_id>policy.context_since)
    await recordGroupHistory(env,chat,m.message_thread_id??0,m.message_id,sender,m.date,text,false,currentPhoto).catch(()=>{});
  if(!policy||m.message_id<=policy.stop_since||m.date<Math.floor(policy.updated_at/1000)||!allowed(policy,sender,inst.owner_chat_id)) return ack();
  let q=question(text,entities,username);
  const quotedPhoto=replied&&human(replied.from)&&replied.chat?.id===chat&&(replied.message_thread_id??0)===(m.message_thread_id??0)
    &&Number.isSafeInteger(replied.message_id)&&replied.message_id!<m.message_id&&replied.message_id!>0
    &&!blockedKeys.some(k=>k in replied)?groupPhoto(replied):undefined;
  if(!q)q=question(text+(currentPhoto||quotedPhoto?' 查看图片':' 请结合最近消息回复'),entities,username);
  if(!q&&directReply&&!text.startsWith('/'))q=text.trim()||(currentPhoto?'查看图片':'');
  // Intent receives caption text only; never the image or its Telegram file ID.
  let intentSince=0;
  if(!q&&!text.startsWith('/')&&validText(text,2000)&&policy.intent_mode!=='off'){
    const sub=await getSubscription(db);
    if(sub?.state!=='active'||sub.expires_at<=now||sub.user_id!==inst.owner_user_id)return ack();
    if(await decideGroupIntent(env,ctx,policy,{chat,thread:m.message_thread_id??0,id:m.message_id,sender,current:text},inst.owner_chat_id,opts).catch(()=>false)){
      q=text.trim();intentSince=policy.intent_since;
    }
  }
  if(!validText(q,2000)) return ack();
  return admitGroupQuestion(env,ctx,inst,policy,m,updateId,q,intentSince,currentPhoto??quotedPhoto,0,opts);
}
async function admitGroupQuestion(env:Env,ctx:ExecutionContext,inst:InstallationRow,policy:Policy,m:GroupMessage,updateId:number,q:string,intentSince:number,image:AttachmentMeta|undefined,botEpoch:number,opts:Options){
  const db=env.DB,chat=m.chat.id,sender=m.from!.id,now=(opts.now??Date.now)();
  if(botEpoch){
    const sub=await getSubscription(db);
    if(sub?.state!=='active'||sub.expires_at<=now||sub.user_id!==inst.owner_user_id)return ack();
  }
  const thread=m.message_thread_id??null, topic=`group:${chat}:${thread??0}`;
  const event= 'evt_tg_'+await sha256Hex([inst.bot_id,chat,updateId,m.message_id].join(':'));
  // Atomically bind the question to its route and current policy generation. No private fields or group history copied.
  const admission=await db.batch([
    db.prepare(`INSERT INTO messages(event_id,update_id,message_id,topic_key,thread_id,message_type,message_date,received_at,text,attachments_json) SELECT ?,?,?,?,?, 'group_text',?,?,?,? WHERE EXISTS(SELECT 1 FROM group_policies WHERE chat_id=? AND revision=? AND mode!='off' AND ? > stop_since AND (?=0 OR (intent_since=? AND intent_mode!='off' AND context_n=? AND context_since=?)) AND (?=0 OR (bot_epoch=? AND bot_remaining>0 AND ? > bot_epoch))) ON CONFLICT(update_id) DO NOTHING`).bind(event,updateId,m.message_id,topic,thread,m.date,now,q,image?JSON.stringify([image]):null,chat,policy.revision,m.message_id,intentSince,intentSince,policy.context_n,policy.context_since,botEpoch,botEpoch,m.message_id),
    db.prepare(`INSERT OR IGNORE INTO group_questions(event_id,chat_id,sender_id,policy_revision,intent_since,bot_epoch) SELECT event_id,?,?,?,?,? FROM messages WHERE event_id=? AND message_type='group_text' AND topic_key=?`).bind(chat,sender,policy.revision,intentSince,botEpoch,event,topic),
  ]);
  if(botEpoch&&(await getGroupRoute(db,event))?.bot_epoch!==botEpoch)return ack();
  const sub=await getSubscription(db);
  if(sub?.state!=='active'||sub.expires_at<=now||sub.user_id!==inst.owner_user_id) return ack();
  if(admission[0]?.meta.changes===1) ctx.waitUntil(pulseTyping(()=>groupResponseStatus(env,event,'keep',opts)));
  // Reuse the same signed callback and durable per-topic delivery lease as private messages.
  for(let i=0;i<4;i++) {
    const head=await claimNextForTopic(db,topic,crypto.randomUUID(),(opts.now??Date.now)(),30000);
    if(!head) break;
    const result=await deliverMessageEvent(db,head,sub,{...opts,allowInlineRetry:true});
    if(result.shouldReturn503) return new Response(null,{status:503,headers:{'Retry-After':String(Math.max(1,Math.min(60,Math.ceil((result.retryAfterMs??1000)/1000))))}});
    if(!['delivered','already_read'].includes(result.outcome)) break;
  }
  return ack();
}
async function getQuestion(env:Env,id:string) {
  const msg=await getMessageByEventId(env.DB,id); requireValid(msg,'group_question_not_found');
  const route=await authorizedGroupRoute(env.DB,msg); requireValid(route,'group_question_not_allowed');
  const inst=await getInstallation(env.DB); requireValid(inst?.bot_id===botIdFromToken(env.TELEGRAM_BOT_TOKEN),'bot_identity_changed');
  return {msg,route};
}
export async function readGroupQuestion(env:Env,ctx:ExecutionContext,id:string) {
  const {msg,route}=await getQuestion(env,id);
  if(await markMessageRead(env.DB,id,Date.now())) {
    await groupResponseStatus(env,id,'begin').catch(()=>{});
    ctx.waitUntil(pulseTyping(()=>groupResponseStatus(env,id,'keep'),true));
  }
  const history=await readGroupHistory(env,ctx,msg,route).catch(()=>undefined);
  const current=await readGroupImage(env,id);
  const historyBlocks:unknown[]=[], historyImages:unknown[]=[];
  let remaining=imageLimit-(current?.metadata.ok&&'byte_size' in current.metadata?current.metadata.byte_size:0);
  // Load only selected same-topic photos, once the question was authorized; never for the decision provider.
  for(const ref of route.bot_epoch?[]:(history?.images??[])){
    if(!await history!.stillAllowed())break;
    try{
      requireValid(remaining>0,'file_too_large');
      const result=await downloadAttachment(env.TELEGRAM_BOT_TOKEN,id,ref.item,0,1,{},remaining);
      requireValid(result.block.type==='image'&&['image/jpeg','image/png','image/webp'].includes(result.metadata.mime_type),'unsupported_image');
      if(!await history!.stillAllowed())break;
      remaining-=result.metadata.byte_size;
      historyBlocks.push(result.block);
      historyImages.push({label:ref.label,ok:true,mime_type:result.metadata.mime_type,byte_size:result.metadata.byte_size});
    }catch{historyImages.push({label:ref.label,ok:false,error:'image_unavailable'});}
  }
  await getQuestion(env,id);
  const includeHistory=history&&await history.stillAllowed();
  return {metadata:{ok:true,scope:'group_public',event_id:id,text:msg.text,...(route.bot_epoch?{sender_kind:'bot'}:{}),
    ...(current?{image:current.metadata}:{}),
    ...(includeHistory?{history:history.text,...(historyImages.length?{history_images:historyImages}:{})}:{})},
    blocks:[...(current?.block?[current.block]:[]),...(includeHistory?historyBlocks:[])]};
}
export async function readGroupImage(env:Env,id:string,opts:Options={}) {
 const {msg}=await getQuestion(env,id);
 const attachments:AttachmentMeta[]=JSON.parse(msg.attachments_json??'[]');
 const item=attachments[0];
 if(!item)return null;
 try {
  const result=await downloadAttachment(env.TELEGRAM_BOT_TOKEN,id,item,0,1,opts,imageLimit);
  requireValid(result.block.type==='image'&&['image/jpeg','image/png','image/webp'].includes(result.metadata.mime_type),'unsupported_image');
  await getQuestion(env,id);
  return {metadata:result.metadata,block:result.block};
 } catch {
  await getQuestion(env,id);
  return {metadata:{ok:false,error:'image_unavailable'},block:undefined};
 }
}
export async function replyGroupQuestion(env:Env,id:string,text:string,opts:Options={}) {
  requireValid(validText(text,4000),'invalid_text');
  const {msg,route}=await getQuestion(env,id);
  const hash=await sha256Hex(JSON.stringify({kind:'group_reply',eventId:id,text}));
  const result=await sendOnce(env.DB,{kind:'reply',key:id,hash,chat:route.chat_id,thread:msg.thread_id,topicKey:msg.topic_key,msg},async()=>{
    const current=await authorizedGroupRoute(env.DB,msg); requireValid(current,'group_question_not_allowed');
    return callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendMessage',{...destination(route.chat_id,msg.thread_id),text,reply_parameters:{message_id:msg.message_id,allow_sending_without_reply:false}},opts);
  },opts);
  if(result.ok&&'telegram_message_id' in result&&result.telegram_message_id){
    const inst=await getInstallation(env.DB);
    if(inst?.bot_id&&await authorizedGroupRoute(env.DB,msg))await recordGroupHistory(env,route.chat_id,msg.thread_id??0,result.telegram_message_id,inst.bot_id,Math.floor((opts.now??Date.now)()/1000),text,true).catch(()=>{});
  }
  return result;
}

export async function groupResponseStatus(env:Env,id:string,action:'begin'|'keep'|'end',opts:Options={}) {
  const {msg,route}=await getQuestion(env,id);
  return updateResponseStatusForRoute(env.DB,env.TELEGRAM_BOT_TOKEN,route.chat_id,msg,action,{...opts,kind:'typing',timeoutMs:5000});
}

// One image generation reservation per authenticated group event. A duplicate
// callback cannot consume another image-generation request; policy changes fence it.
export async function claimGroupImage(env:Env,id:string) {
  const {msg,route}=await getQuestion(env,id);
  requireValid(!route.bot_epoch,'bot_text_only');
  requireValid(msg.read_at!==null,'group_question_unread');
  const now=Date.now();
  requireValid(now < msg.received_at+1800000,'progress_expired');
  const r=await env.DB.prepare(`UPDATE group_questions SET image_claimed_at=?
    WHERE event_id=? AND image_claimed_at IS NULL AND policy_revision=?
    AND EXISTS(SELECT 1 FROM group_policies WHERE chat_id=? AND revision=? AND mode!='off')
    AND NOT EXISTS(SELECT 1 FROM outbox WHERE op_key=?)`)
    .bind(now,id,route.policy_revision,route.chat_id,route.policy_revision,'reply:'+id).run();
  return {ok:true,claimed:r.meta.changes===1};
}
export async function sendGroupImage(env:Env,id:string,mime:unknown,data:string,caption?:string,opts:Options={}) {
  const {msg,route}=await getQuestion(env,id);
  requireValid(!route.bot_epoch,'bot_text_only');
  const claim=await env.DB.prepare('SELECT image_claimed_at FROM group_questions WHERE event_id=?').bind(id).first<{image_claimed_at:number|null}>();
  requireValid(claim?.image_claimed_at!=null,'group_image_not_claimed');
  requireValid(Date.now()<claim.image_claimed_at+1800000,'progress_expired');
  requireValid(caption===undefined||validText(caption,1024),'invalid_caption');
  const photo=await prepareGroupPhoto(mime,data);
  const hash=await sha256Hex(JSON.stringify({kind:'group_image',eventId:id,caption,mime:photo.mime,sha256:photo.sha256}));
  const form=new FormData();
  form.set('chat_id',String(route.chat_id));
  if(msg.thread_id!=null) form.set('message_thread_id',String(msg.thread_id));
  form.set('reply_parameters',JSON.stringify({message_id:msg.message_id,allow_sending_without_reply:false}));
  form.set('photo',photo.blob,photo.name);
  if(caption) form.set('caption',caption);
  // It is the single group reply, not a second independent artifact operation.
  return sendOnce(env.DB,{kind:'reply',key:id,hash,chat:route.chat_id,thread:msg.thread_id,topicKey:msg.topic_key,msg},async()=>{
    requireValid(await authorizedGroupRoute(env.DB,msg),'group_question_not_allowed');
    return callTelegramApi(env.TELEGRAM_BOT_TOKEN,'sendPhoto',form,opts);
  },opts);
}

const managementCommands=[
  {command:'dotmode',description:'群模式：off / owner / allowlist / public'},
  {command:'dotallow',description:'添加白名单成员'},
  {command:'dotdeny',description:'移除白名单成员'},
  {command:'dotstatus',description:'查看当前群模式'},
  {command:'dotcontext',description:'历史消息条数：0～999'},
  {command:'dotintent',description:'自动回复：on / off'},
  {command:'dot2bot',description:'Bot 对话次数：0～999'},
  {command:'stop',description:'停止本群当前任务'},
  {command:'help',description:'查看快捷指令说明'},
];
async function registerOwnerGroupMenu(env:Env,chat:number,opts:Options={}) {
  const inst=await getInstallation(env.DB);
  requireValid(inst?.state==='active'&&inst.owner_chat_id&&inst.bot_id===botIdFromToken(env.TELEGRAM_BOT_TOKEN),'pairing_required');
  requireValid(await getGroupPolicy(env.DB,chat),'group_question_not_allowed');
  const scope={type:'chat_member',chat_id:chat,user_id:inst.owner_chat_id};
  const current=await callTelegramApi<{command:string;description:string}[]>(env.TELEGRAM_BOT_TOKEN,'getMyCommands',{scope},opts);
  requireValid(Array.isArray(current),'invalid_command_response');
  const names=new Set(['init',...managementCommands.map(c=>c.command)]);
  const commands=[...current.filter(c=>!names.has(c.command)),...managementCommands];
  requireValid(commands.length<=100,'too_many_commands');
  if(JSON.stringify(current)!==JSON.stringify(commands)) {
    requireValid(await callTelegramApi<boolean>(env.TELEGRAM_BOT_TOKEN,'setMyCommands',{scope,commands},opts)===true,'command_registration_failed');
  }
  const verified=await callTelegramApi<{command:string;description:string}[]>(env.TELEGRAM_BOT_TOKEN,'getMyCommands',{scope},opts);
  requireValid(Array.isArray(verified)&&!verified.some(v=>v.command==='init')&&managementCommands.every(c=>verified.some(v=>v.command===c.command&&v.description===c.description)),'command_registration_unverified');
}
export async function registerOwnerGroupCommands(env:Env) {
  const inst=await getInstallation(env.DB);
  requireValid(inst?.state==='active'&&inst.owner_chat_id&&inst.bot_id===botIdFromToken(env.TELEGRAM_BOT_TOKEN),'pairing_required');
  const rows=await env.DB.prepare('SELECT chat_id FROM group_policies ORDER BY chat_id LIMIT 100').all<{chat_id:number}>();
  let registered=0,failed=0;const reasons:string[]=[];
  for(const row of rows.results) {
    try{await registerOwnerGroupMenu(env,row.chat_id);registered++;}
    catch(err){failed++; reasons.push(err instanceof TelegramApiError ? err.kind+':'+(err.httpStatus??'') : err instanceof Error ? err.name : 'unknown');}
  }
  return {ok:failed===0,registered,failed,reasons};
}
