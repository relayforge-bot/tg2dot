import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { Miniflare } from 'miniflare';
const token='0:'+'synthetic'.repeat(5),secret='synthetic_webhook_secret_0123456789abcdef',receiverUrl='https://receiver.example.com/telegram/webhook',now=Date.now();
const proof={v:1,bot_id:90001,chat_id:10001,sender_id:10001,message_id:701,update_id:501,message_date:Math.floor(now/1000),received_at:Math.floor(now/1000),text_sha256:createHash('sha256').update('hello').digest('hex')};
const encoded=Buffer.from(JSON.stringify(proof)).toString('base64url'),receipt=encoded+'.'+createHmac('sha256',secret).update('telegram-bridge-receipt-v1.'+encoded).digest('base64url');
const worker=`import {runBridgeTool} from './lib/telegram-bridge.mjs';export default{async fetch(request,env){const {name,action,text,advance=0}=await request.json();return Response.json(await runBridgeTool(name,{...(action?{action}:{}),receipt:${JSON.stringify(receipt)},...(text===undefined?{}:{text})},{db:env.DB,userId:'owner-a',token:${JSON.stringify(token)},secret:${JSON.stringify(secret)},receiverUrl:${JSON.stringify(receiverUrl)},now:()=>${now}+advance}));}};`;
test('Worker text draft remains receipt-bound, survives keepalive and finishes with normal reply',async()=>{
  const calls=[];
  const mf=new Miniflare({modulesRoot:'/',modules:[{type:'ESModule',path:'/worker.mjs',contents:worker},{type:'ESModule',path:'/serverless/tgcloud/lib/ux-contract.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/ux-contract.js',import.meta.url),'utf8')},{type:'ESModule',path:'/serverless/tgcloud/lib/ux-status.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/ux-status.js',import.meta.url),'utf8')},{type:'ESModule',path:'/serverless/tgcloud/lib/approvals.js',contents:readFileSync(new URL('../serverless/tgcloud/lib/approvals.js',import.meta.url),'utf8')},...['receipt-actions.mjs','outbound-media.mjs','reply-timing.mjs','ux-tool-schemas.mjs','telegram-bridge.mjs','telegram.mjs','telegram-progress.mjs','telegram-attachments.mjs'].map(file=>({type:'ESModule',path:'/lib/'+file,contents:readFileSync(new URL('../lib/'+file,import.meta.url),'utf8')}))],compatibilityDate:'2026-05-15',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],cf:false,outboundService:async request=>{
    const method=new URL(request.url).pathname.split('/').at(-1),body=await request.json();calls.push({method,body});
    if(method==='getMe')return Response.json({ok:true,result:{id:90001,is_bot:true}});
    assert.equal(body.chat_id,10001);
    if(method==='sendMessageDraft'){assert.equal(body.draft_id,701);assert.equal(Object.hasOwn(body,'can_stop'),false);assert.equal(Object.hasOwn(body,'parse_mode'),false);return Response.json({ok:true,result:true});}
    if(method==='setMessageReaction')return Response.json({ok:true,result:true});
    assert.equal(method,'sendMessage');assert.equal(body.reply_parameters.message_id,701);return Response.json({ok:true,result:{message_id:702,chat:{id:10001,type:'private'},text:body.text}});
  }});
  try{
    const db=await mf.getD1Database('DB');for(const file of readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())for(const query of readFileSync(new URL('../drizzle/'+file,import.meta.url),'utf8').split('--> statement-breakpoint').filter(s=>s.trim()))await db.prepare(query.trim()).run();
    await db.prepare('INSERT INTO probe_owner VALUES (1,?)').bind('owner-a').run();
    await db.prepare('INSERT INTO telegram_binding VALUES (1,?,?,?,?,?,?,?,?)').bind('owner-a',90001,10001,10001,700,500,'90001:500',Math.floor(now/1000)).run();
    await db.prepare('INSERT INTO telegram_bridge_config VALUES (1,?,?,?,?)').bind('owner-a',receiverUrl,createHash('sha256').update(secret).digest('hex'),Math.floor(now/1000)).run();
    const call=async body=>await(await mf.dispatchFetch('http://worker.test/',{method:'POST',body:JSON.stringify(body)})).json();
    assert.equal((await call({name:'telegram_response_status',action:'begin',text:'A useful partial answer.'})).ok,true);
    assert.equal((await call({name:'telegram_response_status',action:'keep',advance:21000})).ok,true);
    assert.deepEqual(calls.filter(c=>c.method==='sendMessageDraft').map(c=>c.body.text),['A useful partial answer.','A useful partial answer.']);
    assert.equal((await call({name:'telegram_reply_to_bridge',text:'Final answer.',advance:22000})).status,'sent');
    const count=calls.length;assert.equal((await call({name:'telegram_response_status',action:'keep',text:'Never shown',advance:43000})).code,'response_already_finished');assert.equal(calls.length,count);
  }finally{await mf.dispose();}
});
