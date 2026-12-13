import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import Ajv from 'ajv/dist/2020.js';
import {handleMcp} from '../lib/probe.mjs';
import {database} from './helpers/database.mjs';

// Pinned official protocol schema, not assertions copied from our implementation.
const schema=JSON.parse(readFileSync(new URL('./fixtures/mcp-2026-07-28.schema.json',import.meta.url),'utf8'));
const ajv=new Ajv({strict:false,validateFormats:false});
const validators=Object.fromEntries(['DiscoverResult','ListToolsResult','CallToolResult','Result'].map(name=>[name,ajv.compile({$schema:schema.$schema,$defs:schema.$defs,$ref:'#/$defs/'+name})]));
const modernMeta={'io.modelcontextprotocol/protocolVersion':'2026-07-28','io.modelcontextprotocol/clientCapabilities':{}};
function request(method,params={},mode='modern',user='owner-a'){
 const headers={'content-type':'application/json',...(user?{'oai-authenticated-user-id':user}:{})};
 if(mode==='modern'||mode==='header-only')headers['mcp-protocol-version']='2026-07-28';
 return new Request('https://example.test/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{...params,...(['modern','meta-only'].includes(mode)?{_meta:modernMeta}:{})}})});
}
const call=(name,args={},mode='modern',user='owner-a')=>request('tools/call',{name,arguments:args},mode,user);
function assertSchema(name,value){const valid=validators[name](value);assert.equal(valid,true,JSON.stringify(validators[name].errors));}
function ownerContext(){const env=database();env.sql.prepare('INSERT INTO probe_owner (singleton,user_id) VALUES (1,?)').run('owner-a');return env;}

test('modern discovery and tool catalog satisfy the pinned MCP2 schemas',async()=>{
 for(const [method,name]of [['server/discover','DiscoverResult'],['tools/list','ListToolsResult']]){
  const response=await handleMcp(request(method),{});assert.equal(response.status,200);
  const {result}=await response.json();assertSchema(name,result);assert.equal(result.ttlMs,0);assert.equal(result.cacheScope,'private');if(method==='server/discover')assert.equal(result.serverInfo.version,'1.1.0');
 }
});
test('modern tools preserve business results while satisfying CallToolResult',async()=>{
 const env=ownerContext();
 for(const mode of ['modern','header-only','meta-only']){
  const {result}=await (await handleMcp(call('connector_status',{},mode),env)).json();
  assertSchema('CallToolResult',result);assert.equal(result.structuredContent.authenticated,true);assert.equal(result.structuredContent.telegram_contacted,false);
 }
 const {result}=await (await handleMcp(call('connector_status'),{})).json();
 assertSchema('CallToolResult',result);assert.equal(result.isError,true);assert.equal(result.structuredContent.code,'storage_unavailable');
});
test('event catalog and other modern success responses carry common Result fields',async()=>{
 const env=ownerContext();
 for(const method of ['events/list','ping']){
  const params={};
  const {result}=await (await handleMcp(request(method,params),env)).json();assertSchema('Result',result);
  if(method==='events/list')assert.deepEqual(result.events.map(e=>e.name),[]);
 }
});
test('legacy initialization and tools keep their established wire format',async()=>{
 const env=ownerContext();
 const init=await (await handleMcp(request('initialize',{protocolVersion:'2025-06-18'},'legacy'),env)).json();
 assert.equal(init.result.protocolVersion,'2025-06-18');assert.equal(init.result.serverInfo.version,'1.1.0');assert.ok(!Object.hasOwn(init.result,'resultType'));
 const catalog=await (await handleMcp(request('tools/list',{},'legacy'),env)).json();assert.deepEqual(Object.keys(catalog.result),['tools']);
 const status=await (await handleMcp(call('connector_status',{},'legacy'),env)).json();assert.ok(!Object.hasOwn(status.result,'resultType'));assert.equal(status.result.structuredContent.authenticated,true);
});
test('modern authorization and disabled subscriptions never become successful envelopes',async()=>{
 const env=ownerContext();let callbacks=0;
 const denied=await handleMcp(call('connector_status',{},'modern','other-user'),env);assert.equal(denied.status,403);assert.ok((await denied.json()).error);
 const response=await handleMcp(request('events/subscribe',{name:'probe.synthetic',delivery:{url:'https://callback.example/private',secret:'test-secret'}}),env,{fetcher:async()=>{callbacks++;}});
 const value=await response.json();assert.equal(value.error.code,-32601);assert.equal(callbacks,0);assert.ok(!Object.hasOwn(value,'result'));
});
test('diagnostics emit only fixed method names, never request values or arbitrary methods',async()=>{
 const env=ownerContext(),seen=[];
 const deps={logMethod:method=>seen.push(method)};
 await handleMcp(request('server/discover',{secret:'never-log-this'}),env,deps);
 await handleMcp(request('events/subscribe',{delivery:{url:'https://sensitive.example/path',secret:'never-log-this'}}),env,deps);
 await handleMcp(request('attacker-secret-never-log-this'),env,deps);
 await handleMcp(call('connector_status'),env,deps);
 assert.deepEqual(seen,['server/discover','events/subscribe','tools/call']);
});
test('diagnostic sink failures cannot break existing tool behavior',async()=>{
 const response=await handleMcp(call('connector_status'),ownerContext(),{logMethod:()=>{throw new Error('logging unavailable');}});
 assert.equal(response.status,200);assert.equal((await response.json()).result.structuredContent.authenticated,true);
});

test('modern and legacy removed upgrade tool stays unavailable while live native tool retains auth',async t=>{
 const env=ownerContext();t.after(()=>env.sql.close());
 for(const mode of ['modern','legacy']) {
  for(const user of [null,'owner-a','other-user']) {
   const response=await handleMcp(call('telegram_serverless_ux_upgrade',{operation:'status'},mode,user),env);
   const value=await response.json();assert.equal(response.status,user?200:401);
   assert.equal(value.error.code,user?-32602:-32001);assert.ok(!Object.hasOwn(value,'result'));
  }
  for(const user of [null,'other-user']) {
   const response=await handleMcp(call('telegram_serverless_native_migration',{operation:'status'},mode,user),env);
   assert.equal(response.status,user?403:401);assert.ok((await response.json()).error);
  }
 }
 assert.equal(env.sql.prepare('SELECT count(*) n FROM telegram_serverless_ux_upgrade').get().n,0);
});
