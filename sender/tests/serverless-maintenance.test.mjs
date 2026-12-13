import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { maintenanceTools,validMaintenanceArgs,runMaintenanceTool,validReservationDiagnosticArgs,runReservationDiagnostic } from '../lib/serverless-maintenance.mjs';
const token='app123:synthetic_management_secret_only';
function fixture(t,respond){
  const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
  sql.exec("CREATE TABLE probe_owner(singleton INTEGER PRIMARY KEY,user_id TEXT);CREATE TABLE telegram_binding(singleton INTEGER PRIMARY KEY,user_id TEXT,bot_id INTEGER);INSERT INTO probe_owner VALUES(1,'owner');INSERT INTO telegram_binding VALUES(1,'owner',9001);");
  const prepare=(q,a=[])=>({bind(...p){return prepare(q,p);},async first(){return sql.prepare(q).get(...a)??null;}});
  const calls=[];
  const fetcher=async(url,init)=>{calls.push({url,init});if(respond)return respond(url,init);
    if(url.endsWith('/get'))return Response.json({ok:true,result:{revision:7,canonical_modules:{'lib/a':'private source'},static:{secret:'must not return'}}});
    if(url.endsWith('/webhook'))return Response.json({ok:true,result:{url:'https://secret.example/private-path',in_sync:false,pending_update_count:3,last_error_message:token}});
    return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001,sdk_db:true,sdk_fetch:true,abort_timeout:false,web_crypto:true,set_timeout:false},log:[token],time:0.02}});
  };
  const call=(operation='status',options={})=>runMaintenanceTool({operation},{db:{prepare},userId:'owner',token,fetcher,...options});
  return {sql,calls,call};
}
test('maintenance interface accepts only two fixed read-only operations',()=>{
  assert.equal(maintenanceTools.length,3);
  assert.equal(maintenanceTools[1].annotations.readOnlyHint,false);
  assert.equal(validReservationDiagnosticArgs({}),true);
  assert.equal(validReservationDiagnosticArgs({sql:"SELECT 1"}),false);
  assert.equal(maintenanceTools[0].annotations.readOnlyHint,true);
  for(const operation of ['status','inspect_runtime'])assert.equal(validMaintenanceArgs({operation}),true);
  for(const args of [{},{operation:'deploy'},{operation:'run',source:'evil'}, {operation:'status',url:'https://evil.example/'},{operation:'status',app_id:'app999'},null,[]])assert.equal(validMaintenanceArgs(args),false);
});
test('status keeps secret inside fixed official host and returns only sanitized metadata',async t=>{
  const f=fixture(t);const r=await f.call();assert.equal(r.ok,true);assert.equal(r.revision,7);assert.equal(r.module_count,1);assert.equal(r.pending_update_count,3);
  assert.deepEqual(f.calls.map(c=>c.url),['https://cloud.telegram.org/app123/manage/get','https://cloud.telegram.org/app123/manage/webhook']);
  for(const c of f.calls){assert.equal(c.init.redirect,'manual');assert.ok(c.init.signal);assert.equal(c.init.headers.Authorization,'Bearer '+token);assert.equal(c.init.method,'GET');}
  for(const forbidden of [token,'private source','secret.example','private-path','must not return'])assert.ok(!JSON.stringify(r).includes(forbidden));
  assert.equal(r.bot_identity_verified,false);
});
test('runtime probe uses bundled source only, no supplied code or simulated user identity',async t=>{
  const f=fixture(t);const r=await f.call('inspect_runtime');assert.equal(r.ok,true);assert.equal(r.bot_identity_verified,true);
  assert.equal(f.calls.length,2);const c=f.calls[0];assert.equal(c.url,'https://cloud.telegram.org/app123/manage/run');
  const body=JSON.parse(c.init.body);assert.equal(body.module,'endpoints/dotReadOnlyProbe');assert.deepEqual(body.args,{});assert.deepEqual(body.ctx,{});
  assert.deepEqual(Object.keys(body.sources),['endpoints/dotReadOnlyProbe']);
  assert.match(body.sources[body.module],/api\.getMe\(/);assert.doesNotMatch(body.sources[body.module],/sendMessage|db\.(run|insert|update|delete)|fetch\(/);
  assert.ok(!JSON.stringify(r).includes(token));assert.equal(r.capabilities.web_crypto,true);
});
test('missing, unbound or foreign Site owner fails before any management request',async t=>{
  const f=fixture(t);
  for(const userId of ['',null,'another'])assert.equal((await f.call('status',{userId})).ok,false);
  f.sql.prepare('DELETE FROM probe_owner').run();assert.equal((await f.call()).ok,false);assert.equal(f.calls.length,0);
});
test('missing Telegram binding or credential fails before networking',async t=>{
  const f=fixture(t);for(const bad of ['',null,'not a token','app123:bad\n'])assert.equal((await f.call('status',{token:bad})).ok,false);
  f.sql.prepare('DELETE FROM telegram_binding').run();assert.equal((await f.call()).ok,false);assert.equal(f.calls.length,0);
});
test('runtime probe rejects an unexpected bot identity',async t=>{
  const f=fixture(t,()=>Response.json({ok:true,result:{result:{probe_version:1,bot_id:9999}}}));
  const r=await f.call('inspect_runtime');assert.equal(r.ok,false);assert.equal(r.code,'serverless_bot_identity_mismatch');assert.equal(f.calls.length,1);
});
test('redirect/auth/transport errors are redacted and never retried',async t=>{
  for(const status of [302,401,403,429,500]){
    const f=fixture(t,()=>new Response(token,{status,headers:status===302?{Location:'https://evil.example/'}:{}}));
    const r=await f.call();assert.equal(r.ok,false);assert.equal(f.calls.length,1);assert.ok(!JSON.stringify(r).includes(token));
  }
  const f=fixture(t,()=>{throw Error(token);});const r=await f.call();assert.equal(r.ok,false);assert.equal(f.calls.length,1);assert.ok(!JSON.stringify(r).includes(token));
});
test('malformed and oversized management responses fail closed',async t=>{
  for(const body of ['not JSON',JSON.stringify({ok:true,result:[]}), 'x'.repeat(1048577)]){
    const f=fixture(t,()=>new Response(body,{status:200}));assert.equal((await f.call()).ok,false);assert.equal(f.calls.length,1);
  }
});
test('status accepts nullable empty project fields like official CLI without inventing a revision',async t=>{
 for(const project of [{revision:0,canonical_modules:[]},{revision:0,canonical_modules:null},{revision:null,canonical_modules:{}},{}]){
  const f=fixture(t,url=>Response.json({ok:true,result:url.endsWith('/get')?project:{in_sync:false,pending_update_count:0}}));
  const result=await f.call();assert.equal(result.ok,true);assert.equal(result.module_count,0);assert.equal(result.revision,project.revision??null);assert.equal(f.calls.length,2);
 }
});
test('status still rejects corrupt revision or module shapes',async t=>{
 for(const project of [{revision:-1,canonical_modules:{}},{revision:'1',canonical_modules:{}},{revision:1,canonical_modules:['unexpected']},{revision:1,canonical_modules:{x:123}}]){
  const f=fixture(t,()=>Response.json({ok:true,result:project}));assert.equal((await f.call()).ok,false);assert.equal(f.calls.length,1);
 }
});
test('shape diagnostics disclose only fixed type labels, never upstream values',async t=>{
 const f=fixture(t,()=>Response.json({ok:true,result:{revision:token,canonical_modules:[token]}}));
 const r=await f.call();assert.deepEqual(r.diagnostic,{response_stage:'project',revision_type:'string',modules_type:'array',modules_array_empty:false});assert.ok(!JSON.stringify(r).includes(token));
 const g=fixture(t,()=>Response.json({ok:true,result:[]}));assert.deepEqual((await g.call()).diagnostic,{envelope_type:'object',ok_type:'boolean',result_type:'array',response_stage:'project'});
});
test('native preflight uses only fixed bundled code and sanitizes its phase result',async t=>{
 const f=fixture(t,(_url,init)=>{const body=JSON.parse(init.body);if(body.module==='endpoints/dotReadOnlyPreflight'){assert.deepEqual(Object.keys(body.sources).sort(),['endpoints/dotReadOnlyPreflight','lib/approvals','lib/dotBridge','lib/schema-init','lib/ux-contract','lib/ux-rich','lib/ux-schema','lib/ux-status','lib/ux-topics']);assert.deepEqual(body.args,{});assert.deepEqual(body.ctx,{});return Response.json({ok:true,result:{result:{preflight_version:1,passed:false,phase:'reservation_explain',error_name:'TypeError',message:token,secret:token}}});}return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001,table_count:4,attempt_count:0,canary_found:false}}});});
 const r=await f.call('inspect_runtime');assert.deepEqual(r.preflight,{passed:false,phase:'reservation_explain',error_name:'TypeError',error_category:null,explain_category:null});assert.equal(f.calls.length,3);assert.ok(!JSON.stringify(r).includes(token));
});

test('mutating reservation diagnostic is separate, no-args, owner/binding gated, and redacted',async t=>{
 const {createHash}=await import('node:crypto');
 const f=fixture(t,(_url,init)=>{const body=JSON.parse(init.body);if(body.module==='endpoints/dotReadOnlyProbe')return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001}}});assert.equal(body.module,'endpoints/dotReservationDiagnostic');assert.deepEqual(body.args,{});assert.deepEqual(body.ctx,{contract:'dot-bridge-management-v1',owner_id:'owner',bot_id:9001});assert.deepEqual(Object.keys(body.sources).sort(),['endpoints/dotBridge','endpoints/dotReservationDiagnostic','lib/approvals','lib/dotBridge','lib/schema-init','lib/ux-contract','lib/ux-rich','lib/ux-schema','lib/ux-status','lib/ux-topics']);return Response.json({ok:true,result:{result:{diagnostic_version:1,ok:false,phase:'reservation_insert',error_name:'Error',error_category:'parameter_binding',attempt_found:false,state:null,send_blocked:false,no_message_sent:true,message:token}}});});
 f.sql.exec('CREATE TABLE telegram_serverless_verification(singleton INTEGER PRIMARY KEY,user_id TEXT,secret_hash TEXT,bot_id INTEGER,state TEXT,result_code TEXT,checked_at TEXT)');
 f.sql.prepare('INSERT INTO telegram_serverless_verification VALUES(1,?,?,?,?,?,?)').run('owner',createHash('sha256').update(token).digest('hex'),9001,'verified',null,'2026-10-23');
 const prepare=(q,a=[])=>({bind(...p){return prepare(q,p);},async first(){return f.sql.prepare(q).get(...a)??null;}});
 const context={db:{prepare},userId:'owner',token,fetcher:async(url,init)=>{f.calls.push({url,init});const body=JSON.parse(init.body);if(body.module==='endpoints/dotReadOnlyProbe')return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001}}});assert.equal(body.module,'endpoints/dotReservationDiagnostic');assert.deepEqual(body.args,{});assert.deepEqual(body.ctx,{contract:'dot-bridge-management-v1',owner_id:'owner',bot_id:9001});return Response.json({ok:true,result:{result:{diagnostic_version:1,ok:false,phase:'reservation_insert',error_name:'Error',error_category:'parameter_binding',attempt_found:false,state:null,send_blocked:false,no_message_sent:true,message:token}}});}};
 assert.equal((await runMaintenanceTool({operation:'reservation_diagnostic'},context)).code,'invalid_maintenance_arguments');
 assert.equal((await runReservationDiagnostic({sql:'anything'},context)).code,'invalid_diagnostic_arguments');
 assert.equal((await runReservationDiagnostic({},{...context,userId:'other'})).code,'site_owner_not_bound');assert.equal(f.calls.length,0);
 const r=await runReservationDiagnostic({},context);assert.equal(r.operation,'reservation_diagnostic');assert.equal(r.serverless_mutations_performed,true);assert.equal(r.no_message_sent,true);assert.equal(r.automatic_retry_allowed,false);assert.equal(r.diagnostic.phase,'reservation_insert');assert.ok(!JSON.stringify(r).includes(token));assert.equal(f.calls.length,2);
 f.sql.prepare("UPDATE telegram_serverless_verification SET state='failed'").run();assert.equal((await runReservationDiagnostic({},context)).code,'serverless_binding_verification_required');assert.equal(f.calls.length,2);
});

test('preflight sees a nonempty project, conflicting receiver or unusable task queue before activation',async t=>{
 const receiverUrl='https://receiver.example.com/telegram/webhook';
 const run=async ({get={},hook='',tasks={}}={})=>{
  const f=fixture(t,url=>Response.json({ok:true,result:url.endsWith('/get')?
   {revision:0,canonical_modules:{},...get}:url.endsWith('/webhook')?{url:hook}:
   {in_sync:true,queue:{pending:0,running:0},schedules:{},...tasks}}));
  const info=await f.call('status',{freshReceiver:receiverUrl});
  assert.ok(f.calls.every(c=>c.init.method==='GET'));
  assert.ok(!JSON.stringify(info).includes('private.example'));
  return info;
 };
 for(const hook of ['',receiverUrl])assert.equal((await run({hook})).fresh_install_ready,true);
 for(const [options,code] of [
   [{get:{static:{private:'private.example'}}},'native_project_not_empty'],
   [{get:{revision:null}},'native_project_invalid'],
   [{get:{canonical_modules:{foreign:'private.example'}}},'native_project_not_empty'],
   [{hook:'https://private.example'},'unrelated_webhook_present'],
   [{tasks:{queue:{pending:2,running:0}}},'native_tasks_not_empty'],
   [{tasks:{schedules:{job:{}}}},'native_tasks_not_empty'],
   [{tasks:{queue:null}},'native_tasks_unverified'],
   [{tasks:{in_sync:false}},'native_tasks_not_in_sync']]){
  const result=await run(options);
  assert.equal(result.ok,false);
  assert.equal(result.code,code);
 }
});
