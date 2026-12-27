import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
const g=(id,chat,user,text,extra={})=>message(id,{chat:{id:chat,type:'supergroup'},from:{id:user,is_bot:false},text,...(text.startsWith('@bridge_bot ')?{entities:[{type:'mention',offset:0,length:11}]}:{}),...extra});
const send=(b,id,chat,user,text,extra={})=>b.webhook(g(id,chat,user,text,extra));
const ev=b=>b.by('event').map(x=>x.body.eventId);
const score=n=>Response.json({answers:{reply:{type:'noul',noul:n}},usage:{input_tokens:100,output_tokens:1}});
const error=status=>Response.json({error:'test'}, {status});
async function setup(t){
 const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await b.subscribe();return b;
}
const wait=async pred=>{const until=Date.now()+2500;while(!pred()&&Date.now()<until)await new Promise(r=>setTimeout(r,20));assert.ok(pred());};
const alerts=b=>b.by('sendMessage').filter(c=>c.body.chat_id===42&&c.body.text.includes('决策'));
test('default off, owner-only intent command, valid negative never falls back, direct mention and bot reply bypass',async t=>{
 const b=await setup(t);await send(b,10,-101,42,'/dotmode public');
 await send(b,11,-101,77,'dot，帮我查一下');assert.equal(b.by('decision').length,0);
 await send(b,12,-101,77,'/dotintent on');await send(b,13,-101,42,'/dotintent@other_bot on');assert.equal(b.by('decision').length,0);
 await send(b,14,-101,42,'/dotintent on');
 b.handlers.decision=()=>score(.01);await send(b,15,-101,77,'普通消息');
 assert.equal(b.by('decision').length,1);assert.equal(ev(b).length,0);
 await send(b,16,-101,77,'@bridge_bot help');assert.equal(ev(b).length,1);assert.equal(b.by('decision').length,1);
 await send(b,17,-101,77,'那是什么？',{reply_to_message:{chat:{id:-101},from:{id:123,is_bot:true},message_id:400}});
 assert.equal(ev(b).length,2);assert.equal(b.by('decision').length,1);
 await send(b,18,-101,77,'普通消息',{reply_to_message:{chat:{id:-102},from:{id:123,is_bot:true},message_id:400}});
 assert.equal(ev(b).length,2);
 await send(b,19,-101,42,'/dotintent off');await send(b,20,-101,77,'dot，帮我查');assert.equal(b.by('decision').length,2);
});
test('owner-mode internal test fallback, low score stops, true creates one event, duplicate never spends again',async t=>{
 const b=await setup(t);await send(b,30,-103,42,'/dotmode owner');await send(b,31,-103,42,'/dotintent test');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(503):score(.96);
 await send(b,32,-103,77,'not allowed');assert.equal(b.by('decision').length,0);
 await send(b,33,-103,42,'dot，帮我解释一下');assert.equal(b.by('decision').length,2);assert.equal(ev(b).length,1);
 await send(b,33,-103,42,'dot，帮我解释一下');assert.equal(b.by('decision').length,2);assert.equal(ev(b).length,1);
 assert.deepEqual(b.by('decision').map(c=>c.body.model),['jev-1.16.0','perplexity-ai/pplx-decider-v1.3']);
 b.handlers.decision=()=>score(.15);await send(b,34,-103,42,'普通信息');assert.equal(b.by('decision').length,3);
 assert.equal(ev(b).length,1);
});
test('same topic bounded history includes confirmed Dot reply and current sender, zero disables history, no raw identifiers',async t=>{
 const b=await setup(t);await send(b,40,-105,42,'/dotmode public');await send(b,41,-105,42,'/dotcontext 3');
 await send(b,42,-105,77,'old context',{message_thread_id:9});
 await send(b,43,-105,88,'other topic',{message_thread_id:8});
 await send(b,44,-105,77,'@bridge_bot explain DNS',{message_thread_id:9});
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_id:45,message_thread_id:body.message_thread_id}));
 await b.tool('telegram_reply_group_question',{event_id:ev(b)[0],text:'DNS converts names into IP addresses.'});
 await send(b,46,-105,42,'/dotintent on');
 b.handlers.decision=()=>score(.95);await send(b,47,-105,77,'那 DoH 呢？',{message_thread_id:9});
 const state=b.by('decision').at(-1).body.state;
 assert.match(state,/Dot.*DNS converts names/);assert.match(state,/old context/);assert.doesNotMatch(state,/other topic|-105|sender_id/);
 assert.ok(state.length<=12500);assert.equal(ev(b).length,2);
 await send(b,48,-105,42,'/dotcontext 0');await send(b,49,-105,77,'do you know?',{message_thread_id:9});
 assert.doesNotMatch(b.by('decision').at(-1).body.state,/DNS converts|old context/);
});
test('critical alerts immediately even fallback works, 12 exhausted decisions alert once and any successful result resets count',async t=>{
 const b=await setup(t);await send(b,60,-106,42,'/dotmode owner');await send(b,61,-106,42,'/dotintent test');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(402):score(.1);
 await send(b,62,-106,42,'question');await wait(()=>alerts(b).length===1);assert.match(alerts(b)[0].body.text,/余额/);
 await send(b,63,-106,42,'again');assert.equal(alerts(b).length,1);
 assert.equal((await b.tool('bridge_status',{})).decision_health.consecutive_failures,0);
 b.handlers.decision=()=>error(503);
 for(let i=64;i<77;i++)await send(b,i,-106,42,'question '+i);
 await wait(()=>alerts(b).length===2);assert.match(alerts(b)[1].body.text,/12/);
 assert.equal((await b.tool('bridge_status',{})).decision_health.consecutive_failures,13);assert.equal(ev(b).length,0);
 b.handlers.decision=()=>score(.2);await send(b,77,-106,42,'normal');
 assert.equal((await b.tool('bridge_status',{})).decision_health.consecutive_failures,0);
});
test('public production cannot call trial fallback; denied permission, failed notice and disabled group never classify',async t=>{
 const b=await setup(t);await send(b,90,-107,42,'/dotmode public');await send(b,91,-107,77,'/dotintent test');
 await send(b,92,-107,77,'message');assert.equal(b.by('decision').length,0);
 b.handlers.sendMessage=()=>error(403);await send(b,93,-107,42,'/dotintent production');await send(b,94,-107,77,'message');
 assert.equal(b.by('decision').length,0);
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await send(b,95,-107,42,'/dotintent production');b.handlers.decision=()=>error(503);
 await send(b,96,-107,77,'question');assert.equal(b.by('decision').length,1);assert.equal(ev(b).length,0);
 await send(b,97,-107,42,'/dotmode off');await send(b,98,-107,77,'question');assert.equal(b.by('decision').length,1);
});
test('consenting internal public test group falls back; revoking intent during a request prevents fallback and wake',async t=>{
 const b=await setup(t);await send(b,100,-108,42,'/dotmode public');await send(b,101,-108,42,'/dotintent test');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(503):score(.95);
 await send(b,102,-108,77,'dot，解释一下');assert.equal(ev(b).length,1);assert.equal(b.by('decision').length,2);
 let release;
 const blocked=new Promise(r=>release=r);
 b.handlers.decision=async()=>{await blocked;return error(503);};
 const pending=send(b,103,-108,77,'another question');await wait(()=>b.by('decision').length===3);
 await send(b,104,-108,42,'/dotintent off');release();await pending;
 assert.equal(b.by('decision').length,3);assert.equal(ev(b).length,1);
 assert.equal((await b.tool('telegram_read_group_question',{event_id:ev(b)[0]})).ok,false);
 await send(b,105,-108,77,'@bridge_bot still works');assert.equal(ev(b).length,2);
});
test('credential failures alert per provider episode, after recovery later key failure alerts again',async t=>{
 const b=await setup(t);await send(b,110,-109,42,'/dotmode owner');await send(b,111,-109,42,'/dotintent test');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(401):score(.1);
 await send(b,112,-109,42,'question');await wait(()=>alerts(b).length===1);assert.match(alerts(b)[0].body.text,/Key/);
 await send(b,113,-109,42,'question');assert.equal(alerts(b).length,1);
 b.handlers.decision=()=>score(.1);await send(b,114,-109,42,'recovered');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(401):score(.1);
 await send(b,115,-109,42,'question');await wait(()=>alerts(b).length===2);
});
test('on is the simple internal testing command with Perplexity fallback and off disables it',async t=>{
 const b=await setup(t);await send(b,120,-110,42,'/dotmode public');
 await send(b,121,-110,42,'/dotintent on');
 b.handlers.decision=x=>x.body.model.startsWith('jev')?error(503):score(.98);
 await send(b,122,-110,77,'dot，帮我查一个词');assert.equal(ev(b).length,1);
 assert.deepEqual(b.by('decision').map(x=>x.body.model),['jev-1.16.0','perplexity-ai/pplx-decider-v1.3']);
 await send(b,123,-110,42,'/dotstatus');await wait(()=>b.by('sendMessage').some(x=>x.body.text.includes('自动判断：on')));
 await send(b,124,-110,42,'/dotintent off');await send(b,125,-110,77,'dot 再查一个');assert.equal(b.by('decision').length,2);
});
test('intent enable status and help are concise, no parenthetical explanations',async t=>{
 const b=await setup(t);await send(b,130,-111,42,'/dotmode public');await send(b,131,-111,42,'/dotintent on');
 const notice=b.by('sendMessage').find(x=>x.body.reply_parameters?.message_id===131).body.text;
 assert.equal(notice,'自动回复：已开启');
 await send(b,132,-111,42,'/dotintent on');await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===132));
 assert.equal(b.by('sendMessage').find(x=>x.body.reply_parameters?.message_id===132).body.text,'自动回复：已开启');
 await send(b,133,-111,42,'/help');await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===133));
 assert.doesNotMatch(b.by('sendMessage').find(x=>x.body.reply_parameters?.message_id===133).body.text,/[()（）]/);
});

test('natural-language image captions follow group intent while the image never reaches the classifier',async t=>{
 const b=await setup(t);await send(b,300,-130,42,'/dotmode public');
 const photo=[{file_id:'private-file-reference',width:400,height:300}];
 const sendPhoto=(id,chat,sender,caption)=>send(b,id,chat,sender,'',{text:undefined,caption,photo});
 await sendPhoto(301,-130,77,'dot请核查这张图');
 assert.equal(b.by('decision').length,0);assert.equal(ev(b).length,0);
 await send(b,302,-130,42,'/dotintent on');
 b.handlers.decision=()=>score(.05);await sendPhoto(303,-130,77,'普通图片');
 assert.equal(b.by('decision').length,1);assert.equal(ev(b).length,0);
 assert.equal(b.by('getFile').length,0);
 b.handlers.decision=()=>score(.98);await sendPhoto(304,-130,77,'dot你核查一下准确性');
 assert.equal(b.by('decision').length,2);assert.equal(ev(b).length,1);
 assert.match(b.by('decision').at(-1).body.state,/dot你核查一下准确性/);
 assert.doesNotMatch(JSON.stringify(b.by('decision').at(-1).body),/private-file-reference/);
 const row=await b.first('SELECT attachments_json,intent_since FROM messages JOIN group_questions USING(event_id) WHERE update_id=304');
 assert.equal(JSON.parse(row.attachments_json)[0].file_id,'private-file-reference');assert.ok(row.intent_since>0);
 await send(b,305,-130,42,'/dotintent off');
 assert.equal((await b.tool('telegram_read_group_question',{event_id:ev(b)[0]})).ok,false);
 assert.equal(b.by('getFile').length,0);
});

test('other bot text is pseudonymous decision history, never the latest candidate or falsely labeled Dot',async t=>{
 const b=await setup(t);await send(b,600,-105,42,'/dotmode public');await send(b,601,-105,42,'/dotcontext 20');await send(b,602,-105,42,'/dotintent on');
 await send(b,603,-105,555,'other bot test reply',{from:{id:555,is_bot:true,username:'external_test_bot'},message_thread_id:9});
 assert.equal(b.by('decision').length,0);assert.equal(ev(b).length,0);
 b.handlers.decision=()=>score(.01);await send(b,604,-105,77,'ordinary human message',{message_thread_id:9});
 const state=b.by('decision').at(-1).body.state;
 assert.match(state,/Bot \d+: other bot test reply/);assert.doesNotMatch(state,/Dot: other bot test reply|external_test_bot|555/);
 assert.equal(ev(b).length,0);
});
