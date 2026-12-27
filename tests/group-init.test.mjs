import assert from 'node:assert/strict';
import {test} from 'node:test';
import {bridge,ok,message,sent} from './bridge.mjs';
const msg=(id,chat,user,text)=>message(id,{chat:{id:chat,type:'supergroup'},from:{id:user,is_bot:false},text});
const join=(id,chat,by=42,old='left',next='member',bot=123,date=Math.floor(Date.now()/1000))=>({update_id:id,my_chat_member:{chat:{id:chat,type:'supergroup'},from:{id:by,is_bot:false},date,old_chat_member:{status:old,user:{id:bot,is_bot:true}},new_chat_member:{status:next,user:{id:bot,is_bot:true}}}});
const wait=async pred=>{const until=Date.now()+3000;while(!pred()&&Date.now()<until)await new Promise(r=>setTimeout(r,20));assert.ok(pred());};
async function setup(t){
 const b=await bridge(t);await b.run("UPDATE installation SET bot_username='bridge_bot',webhook_active=1 WHERE id=1");
 const menus=new Map();b.handlers.getMyCommands=({body})=>ok(menus.get(body.scope.chat_id)??[]);
 b.handlers.setMyCommands=({body})=>{menus.set(body.scope.chat_id,body.commands);return ok(true);};
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await b.subscribe();return b;
}
test('owner adding bot registers owner-only shortcuts and activates public, no Dot event',async t=>{
 const b=await setup(t);const update=join(501,-301);
 assert.equal((await b.webhook(update)).status,200);
 await wait(()=>b.by('sendMessage').length===1&&b.by('setMyCommands').length===1);
 const guide=b.by('sendMessage')[0].body;assert.equal(guide.chat_id,-301);assert.match(guide.text,/群聊模式：public/);assert.match(guide.text,/20 条/);assert.match(guide.text,/自动回复：已开启/);assert.match(guide.text,/请征得群员同意/);assert.doesNotMatch(guide.text,/\/init|初始化/);
 assert.deepEqual(b.by('setMyCommands')[0].body.scope,{type:'chat_member',chat_id:-301,user_id:42});
 assert.ok(!b.by('setMyCommands')[0].body.commands.some(x=>x.command==='init'));
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-301');assert.equal(p.mode,'public');assert.equal(p.context_n,20);assert.equal(p.intent_mode,'test');assert.equal(p.intent_since,1);assert.equal(p.bot_remaining,0);assert.equal(p.bot_epoch,0);
 await b.webhook(update);await b.webhook(join(502,-301,42,'member','administrator'));
 assert.equal(b.by('sendMessage').length,1);assert.equal(b.by('event').length,0);assert.equal(b.by('decision').length,0);
 b.handlers.decision=()=>Response.json({answers:{reply:{type:'noul',noul:.01}}});
 await b.webhook(msg(503,-301,77,'ordinary'));assert.equal(b.by('decision').length,1);assert.equal(b.by('event').length,0);
});
test('untrusted join actors, wrong bot, stale updates and admin changes do not initialize a group',async t=>{
 const b=await setup(t);
 for(const u of [join(510,-311,77),join(511,-312,42,'left','member',999),join(512,-313,42,'left','member',123,1),join(513,-314,42,'member','administrator')]) await b.webhook(u);
 assert.equal(b.by('sendMessage').length,0);assert.equal(b.by('setMyCommands').length,0);assert.equal((await b.first('SELECT count(*) c FROM group_policies')).c,0);
});
test('removed init is ignored and old shortcut removed; manual settings remain available',async t=>{
 const b=await setup(t);await b.webhook(msg(520,-320,77,'/init'));await b.webhook(msg(521,-320,42,'/init@other_bot'));
 await b.webhook(msg(522,-320,42,'/init'));assert.equal(b.by('sendMessage').length,0);
 await b.webhook(msg(523,-320,42,'/dotmode public'));await b.webhook(msg(524,-320,42,'/dotcontext 50'));await b.webhook(msg(525,-320,42,'/dotintent on'));
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-320');assert.equal(p.mode,'public');assert.equal(p.context_n,50);assert.equal(p.intent_mode,'test');
 await b.webhook(msg(527,-320,42,'/help'));await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===527));
 const help=b.by('sendMessage').find(x=>x.body.reply_parameters?.message_id===527).body.text;
 assert.ok(help.split('\n').every(line=>line.startsWith('/')));assert.doesNotMatch(help,/\/init/);assert.equal(b.by('event').length,0);
 let current=[{command:'init',description:'旧命令'},{command:'custom',description:'保留'}];
 b.handlers.getMyCommands=()=>ok(current);b.handlers.setMyCommands=({body})=>{current=body.commands;return ok(true);};
 assert.equal((await b.tool('telegram_register_owner_group_commands',{})).ok,true);
 assert.ok(!current.some(x=>x.command==='init'));assert.ok(current.some(x=>x.command==='custom'));
});

test('new group defaults require successful notice delivery and rejoining restores defaults',async t=>{
 const b=await setup(t);b.handlers.sendMessage=()=>Response.json({ok:false,error_code:403},{status:403});
 await b.webhook(join(540,-340));await wait(()=>b.by('setMyCommands').length===1);
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-340');assert.equal(p.mode,'public');assert.equal(p.context_n,0);assert.equal(p.intent_mode,'off');
 b.handlers.sendMessage=({body})=>ok(sent({chat:{id:body.chat_id},message_thread_id:body.message_thread_id}));
 await b.webhook(msg(541,-341,42,'/dotmode owner'));await b.webhook(msg(542,-341,42,'/dotcontext 5'));
 const old=await b.first('SELECT * FROM group_policies WHERE chat_id=-341');
 const rejoin=join(543,-341);
 await b.webhook(rejoin);await wait(()=>b.by('sendMessage').some(x=>x.body.chat_id===-341&&x.body.text.includes('20 条')));
 const welcome=b.by('sendMessage').find(x=>x.body.chat_id===-341&&!x.body.reply_parameters&&x.body.text.includes('20 条'));
 assert.equal(welcome.body.text,'群聊模式：public\n历史上下文：20 条\n自动回复：已开启');
 const chosen=await b.first('SELECT * FROM group_policies WHERE chat_id=-341');assert.equal(chosen.mode,'public');assert.equal(chosen.context_n,20);assert.equal(chosen.intent_mode,'test');assert.ok(chosen.revision>old.revision);
 await b.webhook(msg(544,-341,42,'/dotstatus'));await wait(()=>b.by('sendMessage').some(x=>x.body.reply_parameters?.message_id===544&&/public.*20 条.*on/.test(x.body.text)));
 await b.webhook(msg(545,-341,42,'/dotcontext 7'));await b.webhook(rejoin);
 assert.equal((await b.first('SELECT * FROM group_policies WHERE chat_id=-341')).context_n,7);
 assert.equal(b.by('sendMessage').filter(x=>x.body.chat_id===-341&&!x.body.reply_parameters&&x.body.text.includes('20 条')).length,1);

});
test('rejoin invalidates prior group routes and excludes old history without deleting it',async t=>{
 const b=await setup(t);
 await b.webhook(msg(550,-350,42,'/dotmode public'));await b.webhook(msg(551,-350,42,'/dotcontext 5'));
 const prior=Math.floor(Date.now()/1000)-60;
 await b.run("INSERT INTO group_history(chat_id,thread_id,message_id,sender_id,message_date,text,is_bot) VALUES(-350,0,552,77,?,'old-history-marker',0)",prior);
 await b.webhook(message(553,{chat:{id:-350,type:'supergroup'},from:{id:77,is_bot:false},text:'@bridge_bot hello',entities:[{type:'mention',offset:0,length:11}]}));
 const oldEvent=b.by('event').at(-1).body.eventId;
 await b.webhook({...msg(5531,-350,42,'/dot2bot 5'),message:{...msg(5531,-350,42,'/dot2bot 5').message,message_id:554}});
 assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-350')).bot_remaining,5);
 await b.webhook(join(554,-350));await wait(()=>b.by('sendMessage').some(x=>x.body.chat_id===-350&&x.body.text.includes('20 条')));
 b.handlers.decision=()=>Response.json({answers:{reply:{type:'noul',noul:.01}}});
 assert.equal((await b.tool('telegram_read_group_question',{event_id:oldEvent})).ok,false);
 assert.equal((await b.first('SELECT bot_remaining FROM group_policies WHERE chat_id=-350')).bot_remaining,0);
 await b.webhook(msg(555,-350,77,'new-history-marker'));
 await b.webhook(msg(556,-350,77,'another message'));
 assert.equal(b.by('decision').length,2);
 assert.doesNotMatch(JSON.stringify(b.by('decision').at(-1).body),/old-history-marker/);
 assert.match(JSON.stringify(b.by('decision').at(-1).body),/new-history-marker/);
 assert.equal((await b.first("SELECT count(*) c FROM group_history WHERE chat_id=-350 AND text='old-history-marker'")).c,1);
 b.handlers.sendMessage=()=>Response.json({ok:false,error_code:403},{status:403});
 await b.webhook(join(557,-350));await wait(()=>b.by('sendMessage').filter(x=>x.body.chat_id===-350&&x.body.text.includes('20 条')).length===2);
 const p=await b.first('SELECT * FROM group_policies WHERE chat_id=-350');assert.equal(p.mode,'public');assert.equal(p.context_n,0);assert.equal(p.intent_mode,'off');
});
