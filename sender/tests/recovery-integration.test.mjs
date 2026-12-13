import test from 'node:test';
import assert from 'node:assert/strict';
import {recoveryFixture} from './helpers/recovery-fixture.mjs';

test('fresh recovery lineage real native entrypoints deliver nine overlapping photos without later ingress',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,holdFirstPost:true});
 const first=f.handle(1);await f.entered;
 const rest=await Promise.all(Array.from({length:8},(_,i)=>f.handle(i+2)));
 assert.ok(rest.every(r=>r.queued));f.release();await first;
 assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1,2,3,4,5,6,7,8,9]);
 assert.equal(f.callbacks.length,9);assert.equal(f.statusReads.length,0);
});


test('native immediate budget is bounded with slow photos; scheduled fallback owns remaining work',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,holdFirstPost:true,photoDurationMs:5000});
 const began=f.now();
 const first=f.handle(1);await f.entered;
 await Promise.all(Array.from({length:8},(_,i)=>f.handle(i+2)));f.release();await first;
 assert.deepEqual(f.posts,[1,2,3,4,5,6]);assert.deepEqual(f.pending(),[7,8,9]);
 assert.equal(f.now()-began,30000);f.tick(30000);
 assert.equal((await f.scheduled()).ok,true);assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1,2,3,4,5,6,7,8,9]);
 assert.equal(f.now()-began,75000);
 t.diagnostic('fake time: slow burst 6 immediate at 30s; next-minute recovery finishes all 9 at 75s');
});

test('latency separates fast immediate burst from the next scheduled recovery opportunity',{timeout:10000},async t=>{
 const fast=await recoveryFixture(t,{revision:1,holdFirstPost:true,photoDurationMs:100});
 const began=fast.now(),first=fast.handle(1);await fast.entered;
 await Promise.all(Array.from({length:8},(_,i)=>fast.handle(i+2)));fast.release();await first;
 assert.deepEqual(fast.pending(),[]);assert.equal(fast.now()-began,900);assert.equal(fast.scheduledRequests.length,0);
 const fallback=await recoveryFixture(t,{revision:1,photoDurationMs:100});const saved=fallback.now();
 for(let id=1;id<=9;id++)await fallback.seed(id);
 fallback.tick(60000);assert.equal((await fallback.scheduled()).ok,true);
 assert.deepEqual(fallback.pending(),[]);assert.equal(fallback.now()-saved,60900);
 t.diagnostic('fake time: 9 x 100ms photos immediate 0.9s; next-minute fallback 60.9s (not a production SLA)');
});

test('a busy photo topic preserves FIFO while another verified topic makes immediate progress',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,holdFirstPost:true});
 const first=f.handle(1,7);await f.entered;
 await f.handle(2,7);await f.handle(3,8);
 assert.deepEqual(f.accepted(),[3]);assert.deepEqual(f.pending(),[1,2]);
 f.release();await first;
 assert.deepEqual(f.accepted(),[1,2,3]);assert.deepEqual(f.posts,[1,3,2]);
});

test('fresh scheduled handler recovers nine persisted photos after death immediately after enqueue',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1});
 for(let id=1;id<=9;id++)assert.equal((await f.seed(id)).queued,true);
 assert.equal(f.posts.length,0);assert.equal((await f.scheduled()).ok,true);
 assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1,2,3,4,5,6,7,8,9]);assert.equal(f.callbacks.length,9);
});

test('fresh schedule handles loss of both ACK and first status without re-sending',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,loseFirstAck:true});
 await f.handle(1);assert.deepEqual(f.pending(),[1]);assert.equal(f.callbacks.length,1);
 f.tick(61000);assert.equal((await f.scheduled()).ok,true);
 assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1]);assert.deepEqual(f.statusReads,[1,1]);assert.equal(f.callbacks.length,1);
});

test('native terminal queue commit gap repairs under a fresh scheduled handler',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1});
 let failed=false;
 f.setNativeRunHook((q)=>{if(q.startsWith('UPDATE dot_bridge_delivery SET phase=:phase')){failed=true;throw Error('simulated process death before sidecar commit');}});
 await f.handle(1);assert.equal(failed,true);
 assert.deepEqual(f.accepted(),[1]);assert.equal(f.nativeSql.prepare('SELECT phase FROM dot_bridge_delivery').get().phase,'sending');
 f.setNativeRunHook(null);await f.seed(2);f.tick(61000);assert.equal((await f.scheduled()).ok,true);
 assert.deepEqual(f.posts,[1,2]);assert.deepEqual(f.pending(),[]);assert.equal(f.nativeSql.prepare('SELECT phase FROM dot_bridge_delivery WHERE update_id=1').get().phase,'accepted');
});

test('expired native holder cannot settle after successor reconciles and takes its generation',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,holdFirstPost:true});
 const first=f.handle(1);await f.entered;
 // Existing send is uncertain while its transport is held; fresh process must
 // query status and cannot mutate through the expired generation.
 const old=f.nativeSql.prepare('SELECT generation,holder FROM dot_bridge_delivery').get();
 f.tick(61000);assert.equal((await f.scheduled()).ok,true);
 const replacement=f.nativeSql.prepare('SELECT generation,holder FROM dot_bridge_delivery').get();
 assert.ok(replacement.generation>old.generation);assert.notEqual(replacement.holder,old.holder);
 f.release();await first;f.tick(61000);assert.equal((await f.scheduled()).ok,true);
 assert.deepEqual(f.pending(),[]);assert.equal(f.callbacks.length,1);
});


test('death after Receiver accepts preserves native lease and reconciles without a second post',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1});let dead=false;
 f.setNativeRunHook(q=>{if(q.startsWith("UPDATE dot_bridge_ux_inbox SET state='accepted'"))dead=true;if(dead)throw Error('simulated dead native writer');});
 await f.handle(1);assert.equal(dead,true);assert.deepEqual(f.pending(),[1]);assert.equal(f.callbacks.length,1);
 assert.equal(f.nativeSql.prepare('SELECT phase FROM dot_bridge_delivery').get().phase,'sending');
 f.setNativeRunHook(null);f.tick(61000);assert.equal((await f.scheduled()).ok,true);
 assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1]);assert.deepEqual(f.statusReads,[1]);
});

test('fresh scheduled bootstrap handles more than ten identities across finite passes',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1});for(let id=1;id<=25;id++)await f.seed(id);
 for(let pass=0;pass<4;pass++){assert.equal((await f.scheduled()).ok,true);f.tick(61000);}
 assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,Array.from({length:25},(_,i)=>i+1));assert.equal(f.callbacks.length,25);
});

test('concurrent scheduled wakes and repeated nonce cannot multiply native delivery',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1,holdFirstPost:true});await f.seed(1);
 const first=f.scheduled();await f.entered;
 const second=await f.scheduled();assert.equal(second.ok,false);assert.equal(second.sender_code,'recovery_admission_denied');
 f.release();assert.equal((await first).ok,true);assert.deepEqual(f.posts,[1]);assert.equal(f.callbacks.length,1);
 f.tick(61000);const req=f.wakeRequest();assert.equal((await f.wake(req.clone())).status,200);
 f.tick(1000);assert.equal((await f.wake(req)).status,409);assert.deepEqual(f.posts,[1]);
});

test('source drift between bounded batches fails closed before the next native drain',{timeout:10000},async t=>{
 const f=await recoveryFixture(t,{revision:1});for(let id=1;id<=9;id++)await f.seed(id);
 f.setNativeRunHook((q,p)=>{if(q.startsWith("UPDATE dot_bridge_ux_inbox SET state='accepted'")&&p[':id']===3)f.setProject(1,{...f.sources(),'handlers/message':'unreviewed source'});});
 const r=await f.scheduled();assert.equal(r.ok,false);assert.deepEqual(f.posts,[1,2,3]);assert.deepEqual(f.pending(),[4,5,6,7,8,9]);
});

test('disabled endpoint, wrong native revision, and owner drift perform no delivery',{timeout:10000},async t=>{
 for(const mode of ['disabled','revision','owner']){
  const f=await recoveryFixture(t,{revision:1});await f.seed(1);
  if(mode==='disabled')f.env.TELEGRAM_RECOVERY_ENABLED='false';
  if(mode==='revision')f.setProject(2,f.sources());
  if(mode==='owner')f.sender.sql.exec("UPDATE probe_owner SET user_id='different-owner'");
  assert.equal((await f.scheduled()).ok,false);assert.deepEqual(f.posts,[]);assert.deepEqual(f.pending(),[1]);
 }
});

test('signed status with wrong nonce hash or version never settles or blindly resends',{timeout:10000},async t=>{
 for(const patch of [{nonce:'00'.repeat(24)},{payload_sha256:'00'.repeat(32)},{relay_version:1}]){
  const f=await recoveryFixture(t,{revision:1,loseFirstAck:true});await f.handle(1);f.tick(61000);
  f.setStatusTransform(v=>({...v,...patch}));assert.equal((await f.scheduled()).ok,false);
  assert.deepEqual(f.pending(),[1]);assert.deepEqual(f.posts,[1]);assert.equal(f.callbacks.length,1);
 }
});

test('attempt24 retryable and in-flight evidence remains pending then settles on authentic accepted status',{timeout:10000},async t=>{
 for(const state of ['retryable','in_flight']){
  const f=await recoveryFixture(t,{revision:1,loseFirstAck:true});await f.handle(1);
  f.nativeSql.exec("UPDATE dot_bridge_delivery SET attempts=24,phase='reconcile',next_at=0");
  f.setStatusTransform(v=>({...v,state,reason:state==='retryable'?'retryable':'receiver_busy',retry_after_ms:1000}));
  f.tick(61000);assert.equal((await f.scheduled()).ok,true);assert.deepEqual(f.pending(),[1]);assert.deepEqual(f.posts,[1]);
  const row=f.nativeSql.prepare('SELECT phase,attempts,next_at FROM dot_bridge_delivery').get();assert.equal(row.phase,'reconcile');assert.equal(row.attempts,24);assert.ok(row.next_at>=f.now()+300000);
  f.setStatusTransform(null);f.tick(300000);assert.equal((await f.scheduled()).ok,true);
  assert.deepEqual(f.pending(),[]);assert.deepEqual(f.posts,[1]);assert.equal(f.callbacks.length,1);
 }
});
