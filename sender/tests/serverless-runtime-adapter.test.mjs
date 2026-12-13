import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync,readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { DatabaseSync } from 'node:sqlite';
import { createRuntime } from '../serverless/tgcloud/lib/dotBridge.js';
import { database } from './helpers/database.mjs';
import { runServerlessRuntime, validServerlessRuntimeArgs, readServerlessNotificationStatus } from '../lib/serverless-runtime-adapter.mjs';
const token='app123:synthetic_management_secret_only';
const sources={'endpoints/dotBridge':'export default function(){}','lib/dotBridge':'export function createRuntime(){}'};
const NOW=1792797600000;
const bound={bot_id:9001,chat_id:101,sender_id:101};
const proof={v:1,...bound,message_id:4,update_id:5,message_date:NOW/1000,received_at:NOW/1000,text_sha256:'a'.repeat(64)};
const hash=text=>createHash('sha256').update(text).digest('hex');
const sent=(extra={})=>({ok:true,status:'sent',telegram_message_id:10,code:null,replayed:false,automatic_retry_allowed:false,...extra});
const response=value=>Response.json({ok:true,result:{result:value,logs:[token]}});
function fixture(t,respond){
 const f=database();t.after(()=>f.sql.close());
 f.sql.prepare('INSERT INTO probe_owner VALUES(1,?)').run('owner');
 f.sql.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').run('owner',9001,101,101,1,1,'fixture',1);
 f.sql.prepare("INSERT INTO telegram_serverless_route_state VALUES(1,'owner','active')").run();
 const calls=[];
 const fetcher=async(url,init)=>{const body=JSON.parse(init.body);calls.push({url,init,body});return respond?respond(body,calls.length):response(sent());};
 const call=(operation='reply',args={text:'Hello'},options={})=>runServerlessRuntime(operation,args,{db:f.DB,userId:'owner',bound,proof:['reply','complete','begin','keep'].includes(operation)?proof:undefined,token,sources,fetcher,now:()=>NOW,...options});
 const mode=value=>f.sql.prepare('UPDATE telegram_serverless_route_state SET mode=?').run(value);
 return {...f,calls,call,mode};
}
test('runtime accepts only fixed operation and argument shapes',()=>{
 for(const [op,args] of [['reply',{text:'x'}],['complete',{text:'x'}],['begin',{}],['keep',{text:''}],['notify',{notification_key:'n',text:'x'}],['status',{}],['status',{notification_key:'n'}]])assert.equal(validServerlessRuntimeArgs(op,args),true);
 for(const [op,args] of [['run',{source:'x'}],['reply',{text:'x',receipt:'x'}],['reply',{text:'x',url:'https://x'}],['notify',{text:'x',notification_key:'a.b'}],['status',{source:'x'}],['begin',{text:null}],['reply',{text:' '}],['status',[]]])assert.equal(validServerlessRuntimeArgs(op,args),false);
});
test('fixed run request contains internal context and exact bundled source keys only',async t=>{
 const f=fixture(t);const r=await f.call();assert.equal(r.handled,true);assert.equal(r.result.status,'sent');assert.equal(f.calls.length,1);
 const {url,init,body}=f.calls[0];assert.equal(url,'https://cloud.telegram.org/app123/manage/run');assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');assert.ok(init.signal);assert.equal(init.headers.Authorization,'Bearer '+token);
 assert.deepEqual(body,{module:'endpoints/dotBridge',sources,args:{operation:'reply',args:{text:'Hello'}},ctx:{contract:'dot-bridge-management-v1',owner_id:'owner',bot_id:9001,receipt_proof:proof}});
 assert.ok(!JSON.stringify(r).includes(token));assert.ok(!JSON.stringify(f.sql.prepare('SELECT * FROM telegram_serverless_transport').all()).includes('Hello'));
});
test('same irreversible key is replayed locally and different text cannot invoke runtime',async t=>{
 const f=fixture(t);await f.call();assert.equal((await f.call()).result.replayed,true);assert.equal((await f.call('reply',{text:'Other'})).result.code,'reply_already_attempted_with_other_text');assert.equal(f.calls.length,1);
});
test('legacy and paused modes route only never-remote keys to legacy',async t=>{
 const f=fixture(t);f.mode('legacy');assert.equal((await f.call()).requires_legacy,true);f.mode('active');await f.call();f.mode('paused');assert.equal((await f.call()).result.status,'sent');assert.equal((await f.call('complete',{text:'Done'})).result.code,'serverless_runtime_paused');f.mode('legacy');assert.equal((await f.call()).handled,true);assert.equal(f.calls.length,1);
});
test('all existing legacy event records and standalone outbox records retain ownership',async t=>{
 for(const table of ['telegram_bridge_outbox','telegram_bridge_progress','telegram_bridge_completion','telegram_voice_test_outbox']){
  const f=fixture(t);const columns=f.sql.prepare(`PRAGMA table_info(${table})`).all();const values=columns.filter(c=>c.notnull||c.pk).map(c=>c.name==='singleton'?1:c.name==='event_key'?'9001:5':c.name==='user_id'?'owner':c.type==='INTEGER'?1:'fixture');
  f.sql.prepare(`INSERT INTO ${table} (${columns.filter(c=>c.notnull||c.pk).map(c=>c.name).join(',')}) VALUES (${values.map(()=>'?').join(',')})`).run(...values);
  assert.equal((await f.call()).requires_legacy,true,table);assert.equal(f.calls.length,0);
 }
 const f=fixture(t);f.sql.prepare("INSERT INTO telegram_owner_outbox (notification_key,user_id,bot_id,chat_id,text_hash,state,attempted_at) VALUES ('n','owner',9001,101,'hash','ambiguous','now')").run();assert.equal((await f.call('notify',{notification_key:'n',text:'x'})).requires_legacy,true);
});
test('network uncertainty never resends and reconciles exact one-shot key through status only',async t=>{
 const f=fixture(t,(body,n)=>{if(n===1)throw Error(token);assert.equal(body.args.operation,'status');return response({ok:true,owner_verified:true,bridge_active:true,standalone_send_available:true,telegram_contacted:false,event:{reply:sent({text_hash:hash('Hello')}),completion:null,progress:null,operation_locked:false}});});
 assert.equal((await f.call()).result.status,'ambiguous');assert.equal((await f.call()).result.status,'sent');assert.equal((await f.call()).result.replayed,true);assert.deepEqual(f.calls.map(x=>x.body.args.operation),['reply','status']);
});
test('remote rejection and missing or mismatched reconciliation proof stay locked',async t=>{
 for(const remote of [null,sent({text_hash:hash('Other')}),{ok:false,status:'rejected',code:'telegram_rejected',text_hash:hash('Hello')}]){
  const f=fixture(t,(_body,n)=>n===1?response({ok:false,status:'ambiguous',code:'telegram_network_uncertain'}):response({ok:true,event:{reply:remote,completion:null,progress:null,operation_locked:false}}));
  await f.call();await f.call();const r=await f.call('complete',{text:'Done'});assert.equal(r.result.ok,false);assert.ok(f.calls.slice(1).every(c=>c.body.args.operation==='status'));
 }
});
test('notification timeout reconciliation uses same notification key and no receipt proof',async t=>{
 const f=fixture(t,(body,n)=>{if(n===1)throw Error('timeout');assert.deepEqual(body.args,{operation:'status',args:{notification_key:'n'}});assert.equal(body.ctx.receipt_proof,undefined);return response({ok:true,found:true,outcome:sent({text_hash:hash('Hi')})});});
 await f.call('notify',{notification_key:'n',text:'Hi'});assert.equal((await f.call('notify',{notification_key:'n',text:'Hi'})).result.status,'sent');assert.equal(f.calls.length,2);
});
test('confirmed drafts may refresh but uncertain drafts fence every later mutation',async t=>{
 const f=fixture(t,(body,n)=>{if(n===1)return response({ok:true,read_indication:'sent',thinking:'sent',expires_after_seconds:30});if(n===2)throw Error('timeout');assert.equal(body.args.operation,'status');return response({ok:true,event:{reply:null,completion:null,progress:{read_indication:'sent',thinking:'sent',last_draft_at:NOW},operation_locked:false}});});
 assert.equal((await f.call('begin',{})).result.ok,true);assert.equal((await f.call('keep',{text:'Partial'})).result.status,'ambiguous');assert.equal((await f.call('reply',{text:'Final'})).result.ok,false);assert.equal((await f.call('keep',{text:'Partial'})).result.ok,false);assert.deepEqual(f.calls.map(x=>x.body.args.operation),['begin','keep','status','status']);
});
test('owner, binding, proof, token, sources and extra tool fields fail before networking',async t=>{
 const f=fixture(t);
 for(const options of [{userId:'other'},{bound:{...bound,chat_id:102}},{proof:{...proof,sender_id:102}},{proof:{...proof,received_at:1}},{token:'app123:bad\n'},{token:'https://evil.example/'},{sources:{...sources,evil:'x'}},{sources:null}]){assert.equal((await f.call('reply',{text:'x'},options)).result.ok,false);}
 assert.equal((await f.call('reply',{text:'x',sources})).result.ok,false);assert.equal(f.calls.length,0);
});
test('redirect, auth, invalid envelopes and oversize bodies are bounded redacted locked outcomes',async t=>{
 for(const respond of [()=>new Response(token,{status:302,headers:{location:'https://evil.test'}}),()=>new Response(token,{status:403}),()=>new Response('x'.repeat(1048577)),()=>response({ok:true,status:token}),()=>response({...sent(),code:token,text:token,logs:[token],telegram_message_id:token})]){
  const f=fixture(t,respond);const r=await f.call();assert.ok(!JSON.stringify(r).includes(token));assert.equal(f.calls.length,1);f.mode('legacy');assert.equal((await f.call()).handled,true);assert.equal(f.calls.length,1);
 }
});
test('concurrent same event owns one mutation and status cannot release a running native lock',async t=>{
 let release;const gate=new Promise(r=>{release=r;});const f=fixture(t,async body=>{if(body.args.operation==='reply'){await gate;return response(sent());}return response({ok:true,event:{reply:sent({text_hash:hash('Hello')}),completion:null,progress:null,operation_locked:true}});});
 const first=f.call();while(!f.calls.length)await new Promise(r=>setImmediate(r));const second=await f.call();assert.equal(second.result.ok,false);release();assert.equal((await first).result.status,'sent');assert.equal(f.calls.filter(c=>c.body.args.operation==='reply').length,1);
});

test('passive notification status reads redacted local ownership and does not request runtime',async t=>{
 const f=fixture(t);await f.call('notify',{notification_key:'n',text:'Private text'});f.mode('legacy');
 const status=await readServerlessNotificationStatus({db:f.DB,userId:'owner',notification_key:'n'});
 assert.equal(status.attempt_count,1);assert.equal(status.remote_owned,true);assert.equal(status.found,true);assert.equal(status.outcome.status,'sent');assert.equal(status.telegram_contacted,false);assert.equal(f.calls.length,1);assert.ok(!JSON.stringify(status).includes('Private text'));
 const absent=await readServerlessNotificationStatus({db:f.DB,userId:'owner',notification_key:'absent'});assert.equal(absent.remote_owned,false);assert.equal(absent.found,false);
});
test('status cannot unlock reservation gap or mistake prior success for newly claimed keep',async t=>{
 let release;const gate=new Promise(r=>{release=r;});let paused=false;
 const f=fixture(t,body=>body.args.operation==='status'?response({ok:true,event:{reply:null,completion:null,progress:{read_indication:'sent',thinking:'sent'},operation_locked:false}}):response({ok:true,read_indication:'sent',thinking:'sent',expires_after_seconds:30}));
 await f.call('begin',{});
 const wrapped={prepare(query){const prepare=(args=[])=>({bind(...values){return prepare(values);},first(){return f.DB.prepare(query).bind(...args).first();},all(){return f.DB.prepare(query).bind(...args).all();},async run(){if(query.includes('INSERT OR IGNORE INTO telegram_serverless_transport')&&query.includes("'sending',NULL")){paused=true;await gate;}return f.DB.prepare(query).bind(...args).run();}});return prepare();}};
 const keep=f.call('keep',{}, {db:wrapped});t.after(()=>release());for(let spin=0;!paused&&spin<100;spin++)await new Promise(r=>setImmediate(r));assert.equal(paused,true,'fixture must intercept operation reservation before status races it');
 const other=await f.call('reply',{text:'Final'});assert.equal(other.result.ok,false);assert.match(f.sql.prepare("SELECT state FROM telegram_serverless_transport WHERE operation='owner'").get().state,/^sending:keep:/);release();assert.equal((await keep).result.ok,true);
 assert.deepEqual(f.calls.map(c=>c.body.args.operation),['begin','status','keep']);
});
test('storage failure before or after remote request retains permanent ownership and never falls back',async t=>{
 for(const failAt of ['reserve','result']){
  const f=fixture(t);const wrapped={prepare(query){const prepare=(args=[])=>({bind(...values){return prepare(values);},first(){return f.DB.prepare(query).bind(...args).first();},all(){return f.DB.prepare(query).bind(...args).all();},async run(){if((failAt==='reserve'&&query.includes('INSERT OR IGNORE INTO telegram_serverless_transport')&&query.includes("'sending',NULL"))||(failAt==='result'&&query.startsWith('UPDATE telegram_serverless_transport SET state=?,result_json=')))throw Error(token);return f.DB.prepare(query).bind(...args).run();}});return prepare();}};
  const first=await f.call('reply',{text:'Hello'},{db:wrapped});assert.equal(first.result.status,'ambiguous');assert.ok(!JSON.stringify(first).includes(token));f.mode('legacy');assert.equal((await f.call()).handled,true);assert.equal(f.calls.length,failAt==='reserve'?0:1);
 }
});
test('foreign ownership journal collision fails closed instead of falling back',async t=>{
 const f=fixture(t);f.sql.prepare("INSERT INTO telegram_serverless_transport VALUES('event:9001:5','event:9001:5','other','event','owner',NULL,'owned',NULL,'now','now')").run();const r=await f.call();assert.equal(r.handled,true);assert.equal(r.result.code,'serverless_transport_journal_invalid');assert.equal(f.calls.length,0);
});
test('eight-second timeout does not equate abort with native cancellation or enable resend',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});let finish;
 const f=fixture(t,(_body,n)=>n===1?new Promise(resolve=>{finish=()=>resolve(response(sent()));}):response({ok:true,event:{reply:sent({text_hash:hash('Hello')}),completion:null,progress:null,operation_locked:false}}));
 const first=f.call();while(!f.calls.length)await new Promise(resolve=>setImmediate(resolve));
 t.mock.timers.tick(8001);assert.equal((await first).result.code,'serverless_network_uncertain');assert.equal(f.calls[0].init.signal.aborted,true);
 finish();assert.equal((await f.call()).result.status,'sent');assert.deepEqual(f.calls.map(c=>c.body.args.operation),['reply','status']);
});
test('simultaneous fast calls cannot reset a completed irreversible operation',async t=>{
 const f=fixture(t);const results=await Promise.all(Array.from({length:30},()=>f.call()));
 assert.equal(f.calls.filter(c=>c.body.args.operation==='reply').length,1);
 assert.ok(results.every(r=>r.handled===true));assert.equal((await f.call()).result.status,'sent');
});
test('reply and completion use independent durable hashes, outcomes and one-attempt reservations',async t=>{
 const f=fixture(t);await f.call();const edit=await f.call('complete',{text:'Done'});assert.equal(edit.result.status,'sent');assert.equal((await f.call()).result.status,'sent');assert.equal((await f.call('complete',{text:'Done'})).result.replayed,true);assert.equal((await f.call('complete',{text:'Other'})).result.code,'completion_already_attempted_with_other_text');assert.deepEqual(f.calls.map(c=>c.body.args.operation),['reply','complete']);
 assert.equal(f.sql.prepare("SELECT count(*) AS count FROM telegram_serverless_transport WHERE operation<>'owner'").get().count,2);
});

test('late HTTP uncertainty cannot overwrite an already reconciled sent proof',async t=>{
 let rejectFirst;const gate=new Promise((_,reject)=>{rejectFirst=reject;});
 const f=fixture(t,(body,n)=>n===1?gate:response({ok:true,event:{reply:sent({text_hash:hash('Hello')}),completion:null,progress:null,operation_locked:false}}));
 const first=f.call();while(!f.calls.length)await new Promise(r=>setImmediate(r));
 assert.equal((await f.call()).result.status,'sent');rejectFirst(Error('late timeout'));
 assert.equal((await first).result.status,'sent');assert.equal(f.sql.prepare("SELECT state FROM telegram_serverless_transport WHERE operation='reply'").get().state,'sent');assert.equal((await f.call()).result.status,'sent');assert.equal(f.calls.length,2);
});

test('Worker D1 preserves remote ownership, fixed requests and cached result on rollback',async()=>{
 const calls=[];
 const worker=`import {runServerlessRuntime} from './lib/adapter.mjs';export default {async fetch(request,env){const input=await request.json();return Response.json(await runServerlessRuntime(input.operation,input.args,{db:env.DB,userId:'owner',bound:${JSON.stringify(bound)},proof:${JSON.stringify(proof)},token:${JSON.stringify(token)},sources:${JSON.stringify(sources)},now:()=>${NOW}}));}};`;
 const mf=new Miniflare({modulesRoot:'/',modules:[{type:'ESModule',path:'/worker.mjs',contents:worker},{type:'ESModule',path:'/serverless/tgcloud/lib/ux-contract.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/ux-contract.js',import.meta.url),'utf8')},{type:'ESModule',path:'/serverless/tgcloud/lib/ux-rich.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/ux-rich.js',import.meta.url),'utf8')},{type:'ESModule',path:'/serverless/tgcloud/lib/approvals.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/approvals.js',import.meta.url),'utf8')},{type:'ESModule',path:'/lib/reply-timing.mjs',contents:readFileSync(new URL('../lib/reply-timing.mjs',import.meta.url),'utf8')},{type:'ESModule',path:'/lib/adapter.mjs',contents:readFileSync(new URL('../lib/serverless-runtime-adapter.mjs',import.meta.url),'utf8')},{type:'ESModule',path:'/lib/serverless-runtime-bundle.mjs',contents:readFileSync(new URL('../lib/serverless-runtime-bundle.mjs',import.meta.url),'utf8')}],compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],cf:false,outboundService:async request=>{calls.push({url:request.url,body:await request.json()});return response(sent());}});
 try{
  const db=await mf.getD1Database('DB');
  for(const file of readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())for(const query of readFileSync(new URL('../drizzle/'+file,import.meta.url),'utf8').split('--> statement-breakpoint').filter(s=>s.trim()))await db.prepare(query.trim()).run();
  await db.prepare("INSERT INTO probe_owner VALUES (1,'owner')").run();await db.prepare("INSERT INTO telegram_binding VALUES(1,'owner',9001,101,101,1,1,'fixture',1)").run();await db.prepare("INSERT INTO telegram_serverless_route_state VALUES(1,'owner','active')").run();
  const call=async(operation,args)=>(await(await mf.dispatchFetch('https://adapter.test/',{method:'POST',body:JSON.stringify({operation,args})})).json());
  assert.equal((await call('reply',{text:'Hello'})).result.status,'sent');assert.equal((await call('reply',{text:'Hello'})).result.replayed,true);assert.equal(calls.length,1);assert.equal(calls[0].url,'https://cloud.telegram.org/app123/manage/run');assert.deepEqual(calls[0].body.ctx.receipt_proof,proof);
  await db.prepare("UPDATE telegram_serverless_route_state SET mode='legacy'").run();assert.equal((await call('complete',{text:'Done'})).result.code,'serverless_runtime_paused');assert.equal(calls.length,1);
 }finally{await mf.dispose();}
});

function realNativeFixture(t,{reactionRejected=false,draftUncertain=false,loseReplyResponse=false}={}){
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());sql.exec(readFileSync(new URL('../serverless/schema.sql',import.meta.url),'utf8'));sql.prepare("INSERT INTO dot_bridge_config VALUES(1,'owner',9001,101,101,1)").run();
 class BotApiError extends Error {constructor(code){super('synthetic');this.code=code;this.description='Bad request: unsupported reaction';}}
 const apiCalls=[];const api=new Proxy({}, {get:(_,method)=>async args=>{apiCalls.push(method);if(method==='getMe')return {id:9001,is_bot:true};if(method==='setMessageReaction'&&reactionRejected)throw new BotApiError(400);if(method==='sendMessageDraft'&&draftUncertain)throw Error('uncertain draft');if(['setMessageReaction','sendMessageDraft'].includes(method))return true;return {message_id:args.message_id??10,chat:{id:101,type:'private'},text:args.text};}});
 const db={async get(query,params){return sql.prepare(query).get(params)??null;},async run(query,params){return {rowsAffected:Number(sql.prepare(query).run(params).changes)};}};
 const runtime=createRuntime({db,api,BotApiError,now:()=>NOW});let lost=false;
 const f=fixture(t,async body=>{const result=await runtime(body.args,body.ctx);if(loseReplyResponse&&!lost&&body.args.operation==='reply'){lost=true;throw Error('response lost after completed native send');}return response(result);});
 return {...f,nativeSql:sql,apiCalls};
}
test('real native rejected reaction with sent draft does not fence keep or final reply',async t=>{
 const f=realNativeFixture(t,{reactionRejected:true});const begin=await f.call('begin',{});assert.equal(begin.result.ok,false);assert.equal(begin.result.read_indication,'rejected');assert.equal(begin.result.thinking,'sent');
 assert.equal((await f.call('keep',{})).result.ok,true);assert.equal((await f.call()).result.status,'sent');assert.equal(f.apiCalls.filter(method=>method==='setMessageReaction').length,1);assert.equal(f.apiCalls.filter(method=>method==='sendMessage').length,1);
});
test('real native deterministic preconditions allow corrected later operations with new text',async t=>{
 const f=realNativeFixture(t);assert.equal((await f.call('keep',{text:'Too early'})).result.code,'response_not_started');assert.equal((await f.call('begin',{})).result.ok,true);assert.equal((await f.call('keep',{text:'Now valid'})).result.ok,true);
 assert.equal((await f.call('complete',{text:'Old precondition text'})).result.code,'confirmed_reply_required');assert.equal((await f.call()).result.status,'sent');assert.equal((await f.call('complete',{text:'New completion text'})).result.status,'sent');assert.equal(f.apiCalls.filter(method=>method==='sendMessage').length,1);assert.equal(f.apiCalls.filter(method=>method==='editMessageText').length,1);
});
test('settled mixed draft row does not block later exact one-shot status reconciliation',async t=>{
 const f=realNativeFixture(t,{reactionRejected:true,loseReplyResponse:true});await f.call('begin',{});assert.equal((await f.call()).result.status,'ambiguous');assert.equal((await f.call()).result.status,'sent');assert.equal((await f.call('complete',{text:'Done'})).result.status,'sent');assert.equal(f.apiCalls.filter(method=>method==='sendMessage').length,1);
});
test('real native ambiguous draft remains fenced and status never enables final mutation',async t=>{
 const f=realNativeFixture(t,{draftUncertain:true});const begin=await f.call('begin',{});assert.equal(begin.result.thinking,'ambiguous');assert.equal((await f.call()).result.ok,false);assert.equal(f.apiCalls.filter(method=>method==='sendMessage').length,0);assert.deepEqual(f.calls.map(c=>c.body.args.operation),['begin','status']);
});

test('UX source snapshot accepts only the exact canonical third module, while v1 stays two modules',async t=>{
 const canonical=readFileSync(new URL('../serverless/tgcloud/lib/ux-contract.js',import.meta.url),'utf8');
 const uxSources={...sources,'lib/ux-contract':canonical};
 const f=fixture(t);assert.equal((await f.call('reply',{text:'Hello'},{sources:uxSources})).result.status,'sent');
 assert.deepEqual(f.calls[0].body.sources,uxSources);
 for(const snapshot of [{...uxSources,'lib/ux-contract':canonical+'\n'}, {...uxSources,evil:'x'}, {'endpoints/dotBridge':sources['endpoints/dotBridge'],'lib/ux-contract':canonical}]){
  const g=fixture(t);assert.equal((await g.call('reply',{text:'Hello'},{sources:snapshot})).result.code,'serverless_runtime_bundle_unavailable');assert.equal(g.calls.length,0);
 }
});


test('current rich UX snapshot requires exact closed eight-module reviewed set, never optional-module unions',async t=>{
 const {runtimeSources}=await import('../lib/serverless-runtime-bundle.mjs');
 assert.equal(Object.keys(runtimeSources).length,9);
 assert.equal(typeof runtimeSources['lib/ux-rich'],'string');
 const f=fixture(t);assert.equal((await f.call('reply',{text:'Hello'},{sources:runtimeSources})).result.status,'sent');
 for(const snapshot of [
   {...runtimeSources,'lib/ux-rich':runtimeSources['lib/ux-rich']+'\n'},
   {...runtimeSources,unexpected:'export default 1'},
   Object.fromEntries(Object.entries(runtimeSources).filter(([key])=>key!=='lib/ux-rich'))
 ]) {
   const g=fixture(t);assert.equal((await g.call('reply',{text:'Hello'},{sources:snapshot})).result.code,'serverless_runtime_bundle_unavailable');assert.equal(g.calls.length,0);
 }
});
