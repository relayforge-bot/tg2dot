import {renderHome,homePolicy} from './home.mjs';
import {handleRecoveryWake} from '../lib/telegram-recovery.mjs';
import {handleMcp,statusSnapshot,failureCode} from '../lib/probe.mjs';
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
// This worker must be deployed ONLY behind owner-private Sites authentication.
// Sites supplies the authenticated-principal header. Never expose its origin
// directly or trust a client-supplied copy on another hosting platform.
export default {
 async fetch(request,env) {
  const path=new URL(request.url).pathname;
  if(path==='/api/telegram-recovery')return handleRecoveryWake(request,env);
  if(path==='/mcp'||path==='/mcp-admin') {
   if(request.method!=='POST')return new Response(null,{status:405,headers:{...headers,Allow:'POST'}});
   return handleMcp(request,env);
  }
  if(path==='/api/status') {
   if(request.method!=='GET')return new Response(null,{status:405,headers:{...headers,Allow:'GET'}});
   const userId=request.headers.get('oai-authenticated-user-id');
   if(!userId)return Response.json({error:'Sign in with ChatGPT first'},{status:401,headers});
   try{return Response.json(await statusSnapshot(env,userId),{headers});}
   catch(error){
    if(error?.message==='owner_mismatch')return Response.json({error:'owner_mismatch'},{status:403,headers});
    const code=failureCode(error);
    return Response.json({error:code},{status:{storage_unavailable:503,upstream_timeout:504,upstream_error:502,internal_error:500}[code],headers});
   }
  }
  if(path==='/'&&request.method==='GET') {
   if(!request.headers.get('oai-authenticated-user-id'))return new Response(null,{status:302,headers:{...headers,Location:'/signin-with-chatgpt?return_to=%2F'}});
   let snapshot;
   try{snapshot=await statusSnapshot(env,request.headers.get('oai-authenticated-user-id'));}
   catch(error){if(error?.message==='owner_mismatch')return new Response(null,{status:403,headers});}
   return new Response(renderHome(snapshot),{status:snapshot?200:503,headers:{...headers,
    'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':homePolicy,'Referrer-Policy':'no-referrer'}});
  }
  return new Response('Not found',{status:404,headers});
 }
};
