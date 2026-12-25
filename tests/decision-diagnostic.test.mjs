import test from 'node:test';
import assert from 'node:assert/strict';
import {bridge} from './bridge.mjs';

test('decision diagnostic is owner-only, sends identical fixed synthetic cases to three models and never wakes Dot',async t=>{
 const b=await bridge(t);
 assert.equal((await b.rpc('tools/call',{name:'bridge_test_decisions',arguments:{batch:0}},'other')).status,403);
 assert.equal(b.by('decision').length,0);
 b.handlers.decision=()=>Response.json({answers:{reply:{type:'noul',noul:.92}},usage:{input_tokens:123,output_tokens:1}});
 const r=await b.tool('bridge_test_decisions',{batch:0});
 assert.equal(r.ok,true);assert.equal(r.cases.length,4);
 assert.equal(r.models.length,3);assert.equal(b.by('decision').length,12);
 for(const c of r.cases) {
  const calls=b.by('decision').filter(x=>x.body.state===c.state);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[0].body.questions,calls[1].body.questions);
  assert.equal(c.results.length,3);
  for(const v of c.results) {assert.equal(v.score,.92);assert.equal(v.input_tokens,123);assert.ok(v.latency_ms>=0);}
 }
 assert.equal(b.by('event').length,0);assert.equal(b.by('sendMessage').length,0);
 assert.equal(new Set(b.by('decision').map(x=>x.body.model)).size,3);
});
test('decision diagnostic sanitizes upstream failure and rejects unknown batches without requests',async t=>{
 const b=await bridge(t);
 b.handlers.decision=()=>Response.json({error:'upstream sensitive details'},{status:402});
 const r=await b.tool('bridge_test_decisions',{batch:1});
 assert.equal(r.ok,true);assert.ok(!JSON.stringify(r).includes('upstream sensitive'));
 assert.ok(r.cases.every(c=>c.results.every(v=>v.error==='HTTP 402')));
 const count=b.by('decision').length;
 const bad=await b.rpc('tools/call',{name:'bridge_test_decisions',arguments:{batch:99}});
 assert.ok(!(await bad.json()).result?.structuredContent?.ok);
 assert.equal(b.by('decision').length,count);
});
