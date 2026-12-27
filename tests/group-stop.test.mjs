import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
const tag='@bridge_bot';
function g(id,chat,sender,text,extra={}){
 const index=text.indexOf(tag);
 return message(id,{chat:{type:'supergroup',id:chat},from:{id:sender,is_bot:false},text,...(index>=0&&!text.startsWith('/')?{entities:[{type:'mention',offset:index,length:tag.length}]}:{}),...extra});
}
test('owner stop fences all existing group work and budget, leaves other groups and new requests alone',async t=>{
 const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));await b.subscribe();
 const send=(id,chat,sender,text,extra={})=>b.webhook(g(id,chat,sender,text,extra));
 await send(900,-901,42,'/dotmode public');await send(901,-902,42,'/dotmode public');
 await send(902,-901,42,'/dot2bot 5');
 await send(903,-901,55,tag+' bot',{from:{id:55,is_bot:true},message_thread_id:9});
 const botId=b.by('event').at(-1).body.eventId;
 await send(904,-901,77,tag+' human',{message_thread_id:8});const humanId=b.by('event').at(-1).body.eventId;
 await send(905,-902,77,tag+' other group');const otherId=b.by('event').at(-1).body.eventId;
 await send(906,-901,77,'/stop');assert.equal((await b.tool('telegram_read_group_question',{event_id:humanId})).ok,true);
 await send(910,-901,42,'/stop');
 assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-901')).bot_remaining,0);
 for(const event_id of [botId,humanId]){
  assert.equal((await b.tool('telegram_read_group_question',{event_id})).ok,false);
  assert.equal((await b.tool('telegram_reply_group_question',{event_id,text:'must not send'})).ok,false);
  assert.equal((await b.tool('telegram_group_response_status',{event_id,action:'keep'})).ok,false);
  const m=await b.first('SELECT delivery_state,progress_json FROM messages WHERE event_id=?',event_id);
  assert.equal(m.delivery_state,'delivered');assert.equal(JSON.parse(m.progress_json).stopped,true);
 }
 assert.equal((await b.tool('telegram_reply_group_question',{event_id:otherId,text:'other group still works'})).ok,true);
 const before=b.by('event').length;
 await send(909,-901,77,tag+' stale');
 await send(911,-901,55,tag+' bot after stop',{from:{id:55,is_bot:true}});
 assert.equal(b.by('event').length,before);
 await send(912,-901,77,tag+' new message');
 assert.equal(b.by('event').length,before+1);
 assert.equal((await b.tool('telegram_reply_group_question',{event_id:b.by('event').at(-1).body.eventId,text:'new response'})).ok,true);
});
