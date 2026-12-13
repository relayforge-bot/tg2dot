import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handleMcp} from '../lib/probe.mjs';
import {database} from './helpers/database.mjs';
const TOKEN='0:'+('synthetic'.repeat(5));
const CHALLENGE='dot-probe this_is_a_unique_test_challenge_20260930';
const NOW=Math.floor(Date.now()/1000);
const bot={id:90001,is_bot:true,first_name:'Test Bot',username:'synthetic_test_bot'};
const from={id:10001,is_bot:false,first_name:'Test',last_name:'Owner',username:'test_owner'};
const update=(changes={})=>({update_id:501,message:{message_id:41,date:NOW,chat:{id:10001,type:'private',first_name:'Test'},from,text:CHALLENGE,...changes}});
function context(options={}){const f=database();f.sql.prepare('INSERT INTO probe_owner (singleton,user_id) VALUES (1,?)').run('owner-a');return {...f,TELEGRAM_BOT_TOKEN:TOKEN,...options};}
function transport({updates=[update()],webhook='',reject=false,ambiguous=false,botInfo=bot}={}){const calls=[];const fetcher=async(url,options)=>{const method=url.split('/').at(-1);const body=JSON.parse(options.body);calls.push({method,body});let result;if(method==='getMe')result=botInfo;else if(method==='getWebhookInfo')result={url:webhook,has_custom_certificate:false,pending_update_count:updates.length};else if(method==='getUpdates')result=updates;else if(method==='sendMessage'){if(ambiguous)throw new Error('redacted network '+TOKEN);if(reject)return Response.json({ok:false,error_code:400,description:'redacted '+TOKEN},{status:400});result={message_id:77,date:NOW,from:bot,chat:{id:10001,type:'private'},text:body.text};}else throw new Error('unexpected method');return Response.json({ok:true,result});};return {fetcher,calls};}
async function call(env,name,args={},network=transport(),user='owner-a'){const response=await handleMcp(new Request('https://example.test/'+(name==='telegram_send_test_reply'?'mcp-admin':'mcp'),{method:'POST',headers:{'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env,{fetcher:network.fetcher});const rpc=await response.json();return {http:response.status,rpc,data:rpc.result?.structuredContent};}
async function bind(env,network=transport()){const inspected=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},network);const ref=inspected.data.candidates[0].candidate_ref;return call(env,'telegram_bind_test_chat',{candidate_ref:ref,challenge:CHALLENGE,owner_confirmed_in_original_chat:true},network);}

test('health uses only getMe and getWebhookInfo and never returns secret or webhook URL',async()=>{const env=context();const n=transport({webhook:'https://private.example/secret'});const r=await call(env,'telegram_health',{},n);assert.equal(r.data.bot.username,'synthetic_test_bot');assert.equal(r.data.webhook_configured,true);assert.deepEqual(n.calls.map(c=>c.method),['getMe','getWebhookInfo']);assert.ok(!JSON.stringify(r).includes(TOKEN));assert.ok(!JSON.stringify(r).includes('private.example'));});
test('Telegram tools need the pinned owner and a token before network',async()=>{const n=transport();for(const [env,user]of [[context(),null],[context(),'other-user'],[context({TELEGRAM_BOT_TOKEN:undefined}),'owner-a']]){const r=await call(env,'telegram_health',{},n,user);assert.ok(r.http===401||r.http===403||r.data?.code==='token_missing');}assert.equal(n.calls.length,0);});
test('inspection requires no-competing-consumer confirmation and refuses a webhook',async()=>{const env=context();let n=transport();let r=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:false},n);assert.equal(r.rpc.error.code,-32602);assert.equal(n.calls.length,0);n=transport({webhook:'https://private.example/receiver'});r=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},n);assert.equal(r.data.code,'webhook_present');assert.ok(!n.calls.some(c=>c.method==='getUpdates'));});
test('inspection neither acknowledges updates nor changes subscriptions and caches only exact private challenge matches',async()=>{const env=context();const n=transport({updates:[{...update(),update_id:502,message:{...update().message,text:'unrelated private text'}},update({chat:{id:-4,type:'group'}}),update({forward_origin:{type:'user'}}),update({date:NOW-3600}),update()]});const r=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},n);assert.equal(r.data.candidates.length,1);assert.equal(r.data.candidates[0].sender.username,'test_owner');assert.deepEqual(n.calls.find(c=>c.method==='getUpdates').body,{limit:100,timeout:0});assert.equal(env.sql.prepare('SELECT COUNT(*) n FROM telegram_candidates').get().n,1);assert.ok(!JSON.stringify(r).includes('unrelated private text'));assert.ok(!JSON.stringify(env.sql.prepare('SELECT * FROM telegram_candidates').all()).includes(CHALLENGE));});
test('binding never happens merely from inspection and needs exact challenge plus original-chat confirmation',async()=>{const env=context();const n=transport();const r=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},n);assert.equal(env.sql.prepare('SELECT COUNT(*) n FROM telegram_binding').get().n,0);const ref=r.data.candidates[0].candidate_ref;const bad=await call(env,'telegram_bind_test_chat',{candidate_ref:ref,challenge:CHALLENGE,owner_confirmed_in_original_chat:false},n);assert.equal(bad.rpc.error.code,-32602);const mismatch=await call(env,'telegram_bind_test_chat',{candidate_ref:ref,challenge:CHALLENGE+'wrong',owner_confirmed_in_original_chat:true},n);assert.equal(mismatch.data.code,'candidate_not_verified');const good=await call(env,'telegram_bind_test_chat',{candidate_ref:ref,challenge:CHALLENGE,owner_confirmed_in_original_chat:true},n);assert.equal(good.data.bound,true);assert.equal(env.sql.prepare('SELECT chat_id FROM telegram_binding').get().chat_id,10001);});
test('send is fixed text to bound private owner and persists one outcome without duplicate retries',async()=>{const env=context();const n=transport();await bind(env,n);const r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'sent');const sent=n.calls.filter(c=>c.method==='sendMessage');assert.equal(sent.length,1);assert.equal(sent[0].body.chat_id,10001);assert.equal(sent[0].body.text,'Это dot. Тестовая связь с Telegram работает.');assert.equal(sent[0].body.reply_parameters.message_id,41);const again=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(again.data.status,'sent');assert.equal(again.data.replayed,true);assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,1);});
test('send cannot accept arbitrary text or destination and cannot run before owner binding',async()=>{const env=context();const n=transport();let r=await call(env,'telegram_send_test_reply',{send_approved:true,chat_id:999,text:'arbitrary'},n);assert.equal(r.rpc.error.code,-32602);r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.code,'chat_not_bound');assert.equal(n.calls.length,0);});
test('ambiguous send outcomes are durable and never retried',async()=>{const env=context();const n=transport({ambiguous:true});await bind(env,n);let r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'ambiguous');assert.ok(!JSON.stringify(r).includes(TOKEN));r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'ambiguous');assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,1);});
test('known Telegram rejection is recorded and never silently retried',async()=>{const env=context();const n=transport({reject:true});await bind(env,n);let r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'rejected');assert.ok(!JSON.stringify(r).includes(TOKEN));r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'rejected');assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,1);});
test('a different bot token identity cannot send to a prior binding',async()=>{const env=context();await bind(env);const n=transport({botInfo:{...bot,id:90002}});const r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.code,'bot_identity_changed');assert.ok(!n.calls.some(c=>c.method==='sendMessage'));});
test('concurrent send requests produce one Telegram message',async()=>{const env=context();const n=transport();await bind(env,n);const results=await Promise.all([call(env,'telegram_send_test_reply',{send_approved:true},n),call(env,'telegram_send_test_reply',{send_approved:true},n)]);assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,1);assert.equal(env.sql.prepare('SELECT COUNT(*) n FROM telegram_outbox').get().n,1);assert.ok(results.some(r=>r.data.status==='sent'));});
test('an existing inspection lease prevents a second poll without any network',async()=>{const env=context();env.sql.prepare('INSERT INTO telegram_lease VALUES (1,?,?)').run('other-local-operation',NOW+45);const n=transport();const r=await call(env,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},n);assert.equal(r.data.code,'inspection_in_progress');assert.equal(n.calls.length,0);});
test('a persisted in-flight attempt never causes a retry after interruption',async()=>{const env=context();await bind(env);env.sql.prepare('INSERT INTO telegram_outbox (singleton,user_id,bot_id,chat_id,state,attempted_at) VALUES (1,?,?,?,?,?)').run('owner-a',90001,10001,'sending','2026-09-30T18:30:00Z');const n=transport();const r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'ambiguous');assert.equal(n.calls.length,0);});
test('failed outcome storage leaves durable no-retry in-flight state',async()=>{const env=context();const n=transport();await bind(env,n);const real=env.DB.prepare;env.DB.prepare=query=>query.startsWith('UPDATE telegram_outbox')?{bind:()=>({run:async()=>{throw new Error('database unavailable');}})}:real(query);const r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'ambiguous');assert.equal(r.data.code,'send_outcome_storage_uncertain');env.DB.prepare=real;const again=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(again.data.status,'ambiguous');assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,1);});
test('malformed or server-error failure envelopes remain ambiguous',async()=>{for(const response of [{status:502,value:{ok:false}},{status:500,value:{ok:false,error_code:500,description:'upstream error'}},{status:200,value:{ok:false,error_code:400}},{status:408,value:{ok:false,error_code:408}}]){const env=context();const n=transport();const real=n.fetcher;n.fetcher=async(url,options)=>url.endsWith('/sendMessage')?Response.json(response.value,{status:response.status}):real(url,options);await bind(env,n);const r=await call(env,'telegram_send_test_reply',{send_approved:true},n);assert.equal(r.data.status,'ambiguous');assert.equal(env.sql.prepare('SELECT state FROM telegram_outbox').get().state,'ambiguous');}});

test('only the confirmed private binding can supply fresh installation IDs',async t=>{
 const f=context();t.after(()=>f.sql.close());
 const n=transport();
 assert.equal((await call(f,'telegram_health',{},n)).data.installation_binding,undefined);
 const inspect=await call(f,'telegram_inspect_test',{challenge:CHALLENGE,no_other_consumer_confirmed:true},n);
 assert.ok(!JSON.stringify(inspect.data).includes(String(from.id)));
 const args={candidate_ref:inspect.data.candidates[0].candidate_ref,challenge:CHALLENGE,owner_confirmed_in_original_chat:true};
 const changed=transport({botInfo:{...bot,id:99887}});
 assert.equal((await call(f,'telegram_bind_test_chat',args,changed)).data.code,'bot_identity_changed');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_binding').get().n,0);
 const bound=await call(f,'telegram_bind_test_chat',args,n);
 const expected={verified_bot_id:bot.id,verified_owner_chat_id:from.id};
 assert.deepEqual(bound.data.installation_binding,expected);
 assert.deepEqual((await call(f,'telegram_health',{},n)).data.installation_binding,expected);
 assert.equal((await call(f,'telegram_health',{},changed)).data.installation_binding,undefined);
 assert.equal((await call(f,'telegram_health',{},n,'not-owner')).http,403);
});

test('Telegram Start links come only from a verified bot and bind without copying a phrase',async t=>{
 const f=context();
 t.after(()=>f.sql.close());
 const health=async network=>(await call(f,'telegram_health',{},network)).data;
 const {pairing}=await health(transport());
 assert.ok(pairing?.url);
 const url=new URL(pairing.url);
 assert.equal(url.origin,'https://t.me');
 assert.equal(url.pathname,'/synthetic_test_bot');
 const start=url.searchParams.get('start');
 assert.match(start,/^[A-Za-z0-9_-]{1,64}$/);
 assert.equal(pairing.challenge,'/start '+start);
 assert.ok(pairing.expires_at>=NOW+898&&pairing.expires_at<=Math.floor(Date.now()/1000)+900);
 assert.notEqual((await health(transport())).pairing.url,pairing.url);
 assert.ok(!JSON.stringify(pairing).includes(TOKEN));
 const n=transport({updates:[update({text:pairing.challenge,entities:[{type:'bot_command',offset:0,length:6}]})]});
 const inspect=await call(f,'telegram_inspect_test',{challenge:pairing.challenge,no_other_consumer_confirmed:true},n);
 assert.equal(inspect.data.candidates.length,1);
 const args={candidate_ref:inspect.data.candidates[0].candidate_ref,challenge:pairing.challenge};
 assert.equal((await call(f,'telegram_bind_test_chat',args,n)).rpc.error.code,-32602);
 assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_binding').get().n,0);
 const bound=await call(f,'telegram_bind_test_chat',{...args,owner_confirmed_in_original_chat:true},n);
 assert.equal(bound.data.installation_binding.verified_owner_chat_id,from.id);
 assert.equal((await health(n)).pairing,undefined);
 assert.equal(n.calls.some(c=>c.method==='sendMessage'),false);
 assert.ok(!JSON.stringify(f.sql.prepare('SELECT * FROM telegram_candidates').all()).includes(start));
});

test('no Start links for an existing webhook, unsafe username or unverified Site identity',async t=>{
 const f=context();
 t.after(()=>f.sql.close());
 for (const options of [{webhook:'https://example.invalid/hook'},...['bad/name','evil?start=bad','user_name\n','',null].map(username=>({botInfo:{...bot,username}}))]){
  const {data}=await call(f,'telegram_health',{},transport(options));
  assert.equal(data.pairing,undefined);
 }
 assert.equal((await call(f,'telegram_health',{},transport(),null)).http,401);
 assert.equal((await call(f,'telegram_health',{},transport(),'other')).http,403);
});

test('Start proof has its own expiry and is scoped to this bot, token and pinned owner',async t=>{
 const f=context();
 t.after(()=>f.sql.close());
 t.mock.timers.enable({apis:['Date'],now:NOW*1000});
 const {pairing}=(await call(f,'telegram_health')).data;
 assert.ok(pairing?.challenge);
 const {challenge}=pairing;
 const inspect=async(text,options={})=>{
  const n=transport({updates:[update({text,date:Math.floor(Date.now()/1000)})],...options});
  const {data}=await call(f,'telegram_inspect_test',{challenge:text,no_other_consumer_confirmed:true},n);
  assert.ok(!n.calls.some(c=>c.method==='getUpdates'));
  assert.equal(data.code,'pairing_link_invalid_or_expired');
 };
 await inspect(challenge.slice(0,-1)+(challenge.endsWith('A')?'B':'A'));
 await inspect(challenge,{botInfo:{...bot,id:90002}});
 await inspect(challenge,{botInfo:{...bot,username:'renamed_bot'}});
 f.TELEGRAM_BOT_TOKEN=TOKEN+'q';
 await inspect(challenge);
 f.TELEGRAM_BOT_TOKEN=TOKEN;
 const other=context();
 t.after(()=>other.sql.close());
 other.sql.prepare("UPDATE probe_owner SET user_id='owner-b'").run();
 const altered=await call(other,'telegram_inspect_test',{challenge,no_other_consumer_confirmed:true},transport(),'owner-b');
 assert.equal(altered.data.code,'pairing_link_invalid_or_expired');
 const network=transport({updates:[update({text:challenge})]});
 const candidate=(await call(f,'telegram_inspect_test',{challenge,no_other_consumer_confirmed:true},network)).data.candidates[0];
 t.mock.timers.tick(900000);
 await inspect(challenge);
 const bound=await call(f,'telegram_bind_test_chat',{candidate_ref:candidate.candidate_ref,challenge,owner_confirmed_in_original_chat:true},network);
 assert.equal(bound.data.code,'pairing_link_invalid_or_expired');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_binding').get().n,0);
});

test('copied Start messages, quotes, and ambiguous ownership never select an account',async t=>{
 const f=context();
 t.after(()=>f.sql.close());
 const {pairing}=(await call(f,'telegram_health')).data;
 assert.ok(pairing?.challenge);
 const {challenge}=pairing;
 const inspect=async updates=>(await call(f,'telegram_inspect_test',{challenge,no_other_consumer_confirmed:true},transport({updates}))).data;
 const bogus=[{forward_origin:{}},{via_bot:{}},{quote:{}},{reply_to_message:{}},{edit_date:NOW},{sender_chat:{}},{message_thread_id:7},{is_topic_message:true}];
 assert.deepEqual((await inspect(bogus.map(fields=>update({text:challenge,...fields})))).candidates,[]);
 const first=update({text:challenge});
 const duplicate={...first,update_id:502};
 const sole=await inspect([first,duplicate]);
 assert.equal(sole.candidates.length,1);
 const other={update_id:503,message:{...first.message,from:{...from,id:10002},chat:{type:'private',id:10002}}};
 const ambiguous=await inspect([first,other]);
 assert.equal(ambiguous.code,'pairing_multiple_accounts');
 assert.deepEqual(ambiguous.candidates,[]);
 const result=await call(f,'telegram_bind_test_chat',{challenge,candidate_ref:sole.candidates[0].candidate_ref,
   owner_confirmed_in_original_chat:true},transport());
 assert.equal(result.data.code,'pairing_multiple_accounts');
 assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_binding').get().n,0);
});

test('successful binding does not authorize or schedule a test reply',async t=>{
 const f=context();t.after(()=>f.sql.close());
 const n=transport();
 const result=await bind(f,n);
 assert.equal(result.data.bound,true);
 assert.equal(result.data.approved_test_reply,undefined);
 assert.equal(n.calls.filter(c=>c.method==='sendMessage').length,0);
});

test('one owner action pairs Start privately without returning the Telegram profile or a test send',async t=>{
  const f=context();
  t.after(()=>f.sql.close());
  const {pairing:{challenge}}=(await call(f,'telegram_health')).data;
  const args={challenge,no_other_consumer_confirmed:true,owner_confirmed_in_original_chat:true};
  const network=transport({updates:[update({text:challenge})]});
  for(const bad of [{no_other_consumer_confirmed:false},{owner_confirmed_in_original_chat:false},
    {chat_id:from.id},{candidate_ref:'90001:501'},{test_reply:true}]){
    assert.equal((await call(f,'telegram_pair_owner',{...args,...bad},network)).rpc.error.code,-32602);
  }
  assert.equal((await call(f,'telegram_pair_owner',args,network,'other')).http,403);
  assert.equal(network.calls.length,0);
  const result=await call(f,'telegram_pair_owner',args,network);
  assert.deepEqual(result.data,{ok:true,bound:true,replayed:false,
    installation_binding:{verified_bot_id:bot.id,verified_owner_chat_id:from.id}});
  assert.ok(!JSON.stringify(result).includes(challenge));
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM telegram_binding').get().n,1);
  assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM telegram_lease').get().n,0);
  const repeated=(await call(f,'telegram_pair_owner',args,network)).data;
  assert.equal(repeated.code,'chat_already_bound');
  // Lost response: fetch the same private handoff, without another poll.
  const recovered=(await call(f,'telegram_health',{},network)).data;
  assert.deepEqual(recovered.installation_binding,result.data.installation_binding);
  assert.equal(network.calls.filter(c=>c.method==='getUpdates').length,1);
  assert.deepEqual(network.calls.find(c=>c.method==='getUpdates').body,{limit:100,timeout:0});
  assert.ok(network.calls.every(c=>['getMe','getWebhookInfo','getUpdates'].includes(c.method)));
});

test('pairing never guesses an account from a forwarded, missing, ambiguous or truncated update batch',async t=>{
  for(const scenario of ['missing','forwarded','many','full','webhook','expired']){
    const f=context();
    t.after(()=>f.sql.close());
    const {pairing}=(await call(f,'telegram_health')).data;
    const challenge=scenario==='expired'?'/start tg2dot_'+'x'.repeat(48):pairing.challenge;
    const first=update({text:challenge});
    const second={...update({text:challenge,chat:{type:'private',id:999},from:{...from,id:999}}),update_id:502};
    const updates={missing:[],forwarded:[update({text:challenge,forward_origin:{}})],many:[first,second],
      full:[first,...Array.from({length:99},(_,i)=>({...update({text:'other'}),update_id:502+i}))]};
    const n=transport({updates:updates[scenario]??[first],webhook:scenario==='webhook'?'https://foreign.example/h':''});
    const r=await call(f,'telegram_pair_owner',{challenge,no_other_consumer_confirmed:true,owner_confirmed_in_original_chat:true},n);
    assert.equal(r.data.code,({many:'pairing_multiple_accounts',full:'pairing_batch_full',webhook:'webhook_present',
      expired:'pairing_link_invalid_or_expired'})[scenario]??'pairing_not_observed',scenario);
    assert.ok(!JSON.stringify(r).includes('candidate_ref'));
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM telegram_binding').get().n,0);
    assert.equal(f.sql.prepare('SELECT COUNT(*) n FROM telegram_lease').get().n,0);
    assert.ok(!n.calls.some(c=>c.method==='sendMessage'));
  }
});

test('a last-second webhook change or expired Start cannot commit a pending pairing',async t=>{
  t.mock.timers.enable({apis:['Date'],now:NOW*1000});
  for (const changed of ['hook','time']){
    const f=context();
    t.after(()=>f.sql.close());
    const {challenge}=(await call(f,'telegram_health')).data.pairing;
    let hookReads=0;
    const network=transport({updates:[update({text:challenge,date:Math.floor(Date.now()/1000)})]});
    const fetcher=async (url,init)=>{
      if(url.endsWith('/getWebhookInfo')&&++hookReads===2){
        if(changed==='hook')return Response.json({ok:true,result:{url:'https://foreign.example/private'}});
        t.mock.timers.tick(900000);
      }
      return network.fetcher(url,init);
    };
    const result=await call(f,'telegram_pair_owner',{challenge,no_other_consumer_confirmed:true,
      owner_confirmed_in_original_chat:true},{fetcher});
    assert.equal(result.data.code,changed==='hook'?'webhook_present':'pairing_link_invalid_or_expired');
    assert.equal(f.sql.prepare('SELECT count(*) n FROM telegram_binding').get().n,0);
    assert.ok(!JSON.stringify(result).includes('foreign.example'));
  }
});
