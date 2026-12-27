import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
const tag='@bridge_bot';
function g(id,chat,user,text,extra={}) {
 const index=text.indexOf(tag);
 return message(id,{chat:{id:chat,type:'supergroup'},from:{id:user,is_bot:false},text,...(index>=0&&!text.startsWith('/')?{entities:[{type:'mention',offset:index,length:tag.length}]}:{}),...extra});
}
const human=(b,id,chat,user,text)=>b.webhook(g(id,chat,user,text));
const bot=(b,id,chat,user,text=tag+' hello',extra={})=>b.webhook(g(id,chat,user,text,{from:{id:user,is_bot:true,username:'test_other_bot'},...extra}));
const events=b=>[...new Set(b.by('event').map(x=>x.body.eventId))];
async function setup(t){const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));await b.subscribe();return b;}
test('bot wake is owner enabled, group-shared, atomic and deduplicated, last reservation remains available',async t=>{
 const b=await setup(t);await human(b,800,-801,42,'/dotmode public');await human(b,801,-801,42,'/dotcontext 20');
 await bot(b,802,-801,55);assert.equal(events(b).length,0);
 await human(b,803,-801,77,'/dot2bot 10');await bot(b,804,-801,55,tag+' blocked');assert.equal(events(b).length,0);
 await human(b,805,-801,42,'/dot2bot 2');
 await bot(b,806,-801,55,'ordinary text');
 await bot(b,807,-801,42,'/dot2bot 999');
 await bot(b,808,-802,55);await bot(b,809,-801,123);assert.equal(events(b).length,0);
 const rs=await Promise.all([bot(b,810,-801,55),bot(b,810,-801,55),bot(b,811,-801,56),bot(b,812,-801,57),bot(b,813,-801,58)]);
 assert.equal(rs.every(x=>[200,503].includes(x.status)),true);
 const qs=await b.first('SELECT count(*) c FROM group_questions WHERE chat_id=-801');
 assert.equal(qs.c,2);
 assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-801')).bot_remaining,0);
 await bot(b,814,-801,59);assert.equal((await b.first('SELECT count(*) c FROM group_questions WHERE chat_id=-801')).c,2);
 for(const id of events(b)){const q=await b.tool('telegram_read_group_question',{event_id:id});assert.equal(q.ok,true);assert.equal(q.sender_kind,'bot');assert.equal((await b.tool('telegram_claim_group_image',{event_id:id})).ok,false);assert.equal((await b.tool('telegram_reply_group_question',{event_id:id,text:'hello'})).ok,true);assert.equal((await b.tool('telegram_reply_group_question',{event_id:id,text:'hello'})).ok,true);}
 assert.equal(b.by('sendMessage').filter(x=>x.body.text==='hello').length,events(b).length);
 assert.equal(b.by('decision').length,0);
});
test('direct replies can consume capacity; off/rearm revoke old events and stale updates cannot spend a new budget',async t=>{
 const b=await setup(t);await human(b,820,-821,42,'/dotmode public');await human(b,821,-821,42,'/dot2bot 2');
 await bot(b,822,-821,55,'reply to Dot',{reply_to_message:{from:{id:123,is_bot:true},chat:{id:-821},message_id:819}});
 const first=events(b)[0];assert.ok(first);
 await human(b,823,-821,42,'/dot2bot 0');assert.equal((await b.tool('telegram_reply_group_question',{event_id:first,text:'revoked'})).ok,false);
 await human(b,824,-821,42,'/dot2bot 1');await bot(b,820,-821,55,tag+' stale');
 assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-821')).bot_remaining,1);
 await bot(b,825,-821,55,tag+' new');assert.equal(events(b).length,2);
 await human(b,826,-821,42,'/dotmode off');assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-821')).bot_remaining,0);
 assert.equal((await b.tool('telegram_read_group_question',{event_id:events(b)[1]})).ok,false);
});
