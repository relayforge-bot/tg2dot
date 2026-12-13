import {workerOptions} from './helpers/worker.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,readdirSync} from 'node:fs';
import {Miniflare} from 'miniflare';
const token='app123:synthetic_management_secret_only';
const worker=`import{runMaintenanceTool,maintenanceStatus}from './lib/serverless-maintenance.mjs';export default{async fetch(request,env){const args=await request.json();const options={db:env.DB,userId:'owner-a',token:${JSON.stringify(token)}};return Response.json(args.passive?await maintenanceStatus(options):await runMaintenanceTool(args,options));}};`;
test('Worker enforces fixed management endpoint, refuses redirect and stores redacted verification in D1',async()=>{
 const calls=[];let redirect=false;
 const mf=new Miniflare({...workerOptions(worker),d1Databases:['DB'],outboundService:async request=>{
  calls.push(request.url);assert.equal(request.url,'https://cloud.telegram.org/app123/manage/run');assert.equal(request.method,'POST');assert.equal(request.headers.get('authorization'),'Bearer '+token);
  const body=await request.json();assert.ok(['endpoints/dotReadOnlyProbe','endpoints/dotTransportProbe'].includes(body.module));assert.deepEqual(Object.keys(body.sources),body.module==='endpoints/dotTransportProbe'?[body.module,'lib/ux-contract']:[body.module]);assert.deepEqual(body.args,{});assert.deepEqual(body.ctx,{});assert.ok(body.sources[body.module].includes('api.getMe()'));assert.ok(!body.sources[body.module].includes(token));
  if(redirect)return new Response(null,{status:302,headers:{location:'https://must-not-receive.example/leak'}});
  return Response.json({ok:true,result:{result:{probe_version:1,bot_id:9001,sdk_db:true,sdk_fetch:true}}});
 }});
 try{
  const db=await mf.getD1Database('DB');
  for(const file of readdirSync(new URL('../drizzle/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())for(const query of readFileSync(new URL('../drizzle/'+file,import.meta.url),'utf8').split('--> statement-breakpoint').filter(s=>s.trim()))await db.prepare(query.trim()).run();
  await db.prepare('INSERT INTO probe_owner VALUES (1,?)').bind('owner-a').run();await db.prepare('INSERT INTO telegram_binding VALUES(1,?,?,?,?,?,?,?,?)').bind('owner-a',9001,101,101,1,1,'fixture',1).run();
  const call=async args=>await(await mf.dispatchFetch('https://worker.test/',{method:'POST',body:JSON.stringify(args)})).json();
  let result=await call({operation:'inspect_runtime'});assert.equal(result.bot_identity_verified,true);assert.equal(result.verification_cached,true);assert.equal(result.serverless_mutations_performed,false);
  assert.equal((await call({passive:true})).serverless_management_verified,true);assert.equal(calls.length,2);
  redirect=true;result=await call({operation:'inspect_runtime'});assert.equal(result.code,'serverless_redirect_refused');assert.equal(calls.length,3);
  const status=await call({passive:true});assert.equal(status.serverless_management_verified,false);assert.equal(status.serverless_management_verification_state,'failed');assert.equal(status.serverless_management_status_code,'serverless_redirect_refused');
  const cache=await db.prepare('SELECT * FROM telegram_serverless_verification').first();assert.ok(!JSON.stringify(cache).includes(token));assert.equal(cache.secret_hash.length,64);
 }finally{await mf.dispose();}
});
