import test from 'node:test';
import assert from 'node:assert/strict';
import { database } from './helpers/database.mjs';
import { renderHome } from '../worker/home.mjs';
import { exchangeTiming, replySummary } from '../lib/reply-timing.mjs';

function setup(t) {
  const local = database();
  t.after(()=>local.sql.close());
  local.sql.prepare("INSERT INTO telegram_binding VALUES(1,'owner',21,22,22,3,4,'fixture',1)").run();
  const sent = {ok:true,status:'sent',telegram_message_id:91};
  let id = 0;
  const add = (seconds, {bot=21, user='owner', op='reply', state='sent', raw, extra}={})=>{
    const base='event:'+bot+':'+(++id);
    const at=new Date(1800000000000+id*1000).toISOString();
    local.sql.prepare("INSERT INTO telegram_serverless_transport VALUES(?,?,?,'event',?,NULL,?,?,?,?)")
      .run(base+'/'+op,base,user,op,state,raw??JSON.stringify({...sent,reply_elapsed_s:seconds,...extra}),at,at);
  };
  return {add,summary:(user='owner')=>replySummary(local.DB,user)};
}

test('timing uses Telegram seconds only on a new confirmed reply, including same-second replies',()=>{
  const ok={ok:true,status:'sent',telegram_sent_at_s:1721};
  assert.equal(exchangeTiming(ok,1721,1721000).elapsed_s,0);
  assert.equal(exchangeTiming(ok,1701,1721000).elapsed_s,20);
  for (const change of [{replayed:true},{status:'ambiguous'},{ok:false},{telegram_sent_at_s:null},
    {telegram_sent_at_s:1700},{telegram_sent_at_s:1721.5},{telegram_sent_at_s:1782}])
    assert.equal(exchangeTiming({...ok,...change},1701,1721000),null);
});

test('last 50 confirmed owner sends have separate sample counts and nearest-rank percentiles',async t=>{
  const f=setup(t);
  assert.equal((await f.summary()).confirmed,0);
  f.add(50000);
  for(let seconds=1;seconds<=49;seconds++)f.add(seconds,{op:seconds%2?'artifact':'reply'});
  f.add(0);
  assert.deepEqual(await f.summary(),{scope:'telegram_message_dates',resolution_ms:1000,client_visibility_measured:false,
    window:50,confirmed:50,samples:50,last_s:0,p50_s:24,p95_s:47,max_s:49});
  for (const key of [{bot:23},{user:'other'},{op:'complete'},{op:'approval'},{state:'ambiguous'}]) f.add(999999,key);
  assert.equal((await f.summary()).last_s,0);
  assert.equal((await f.summary('other')).confirmed,0);
});

test('history without timestamps and invalid outcomes cannot invent timing or expose stored content',async t=>{
  const f=setup(t);
  f.add(12); f.add(4,{extra:{replayed:true}}); f.add(3,{extra:{ok:false}});
  f.add(7,{extra:{telegram_message_id:null}}); f.add(6,{raw:'broken'});
  f.add(undefined,{extra:{private:'do not display'}});
  const summary=await f.summary();
  assert.equal(summary.confirmed,2);
  assert.equal(summary.samples,1);
  assert.equal(summary.last_s,null);
  assert.equal(summary.p50_s,12);
  assert.doesNotMatch(JSON.stringify(summary),/private|owner|telegram_message_id|display/);
});

test('private setup page marks the first exchange only after confirmation and prints numbers only',()=>{
  const page = (confirmed,samples=1,last_s=7,phase='active')=>renderHome({
    install_state:{phase},reply_latency:{confirmed,samples,last_s,p50_s:1,p95_s:3,max_s:'<script>'}});
  assert.match(page(0),/Можно писать боту/);
  assert.match(page(1),/Обмен подтверждён/);
  assert.match(page(1),/7 с/);
  assert.match(page(1,1,0),/Менее секунды/);
  assert.doesNotMatch(page(1,0,null),/Можно писать боту|null|undefined/);
  assert.doesNotMatch(page(1,1,'<script>'),/<script>/);
  assert.doesNotMatch(page(1,1,3,'native'),/Обмен подтверждён/);
});
