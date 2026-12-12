/** Reuse the existing one-attempt outbound journal; never retry an uncertain notice. */
import {createRuntime} from './dotBridge.js';
import {readUxConfig,admitRoute} from './ux-topics.js';
import {deliverySchema} from './delivery-state.js';
export async function rejectionNotice(update,reason,{db,api,config,crypto,now}){
 const m=update.message;
 if(!m||m.chat?.type!=='private'||m.chat.id!==config.chat_id||m.from?.id!==config.sender_id||m.from.is_bot!==false||m.sender_chat||m.is_automatic_forward||['business_connection_id','sender_business_bot','edit_date','guest_query_id','receiver_user','ephemeral_message_id','direct_messages_topic'].some(k=>Object.prototype.hasOwnProperty.call(m,k)))return;
 if(!await deliverySchema(db))return;
 const old=await db.get('SELECT update_id FROM dot_bridge_rejections WHERE update_id=:id',{':id':update.update_id});if(old)return;
 const ux=await readUxConfig(db,config);let route=null,topic=null;
 try{
  if(ux){
   topic=await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id',{':id':m.message_thread_id??0});
   // The same fully authenticated ordinary owner metadata as ingress, INSERT-only.
   if(!topic&&Number.isSafeInteger(m.message_thread_id)&&m.message_thread_id>0){
    await db.run("INSERT OR IGNORE INTO dot_bridge_topics(thread_id,topic_key,owner_id,bot_id,chat_id,name,state,created_at,updated_at,lifecycle_message_id,name_updated_at,name_message_id) SELECT :id,:key,:owner,:bot,:chat,'Тема','open',:at,:at,:message,1,1 WHERE EXISTS (SELECT 1 FROM dot_bridge_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1) AND EXISTS (SELECT 1 FROM dot_bridge_ux_config WHERE singleton=1 AND owner_id=:owner AND bot_id=:bot AND chat_id=:chat AND sender_id=:sender AND enabled=1)",{':id':m.message_thread_id,':key':'telegram_topic_'+m.message_thread_id,':owner':config.owner_id,':bot':config.bot_id,':chat':config.chat_id,':sender':config.sender_id,':at':m.date*1000,':message':m.message_id});
    topic=await db.get('SELECT * FROM dot_bridge_topics WHERE thread_id=:id',{':id':m.message_thread_id});
   }
   route=admitRoute(m,ux,topic);
  }else if(m.message_thread_id===undefined&&m.is_topic_message!==true)route={kind:'legacy_general'};
 }catch{/* Closed/unknown routes have evidence but never a General fallback. */}
 const reservation=await db.run("INSERT OR IGNORE INTO dot_bridge_rejections(update_id,owner_id,bot_id,chat_id,route_json,reason,notice_state,created_at) VALUES(:id,:owner,:bot,:chat,:route,:reason,:state,:at)",{':id':update.update_id,':owner':config.owner_id,':bot':config.bot_id,':chat':config.chat_id,':route':JSON.stringify(route),':reason':reason,':state':route?'reserved':'route_unavailable',':at':now()});
 if(Number(reservation.rowsAffected)!==1||!route)return;
 const runtime=createRuntime({db,api,crypto,now}),ctx={contract:'dot-bridge-management-v1',owner_id:config.owner_id,bot_id:config.bot_id};
 const notification_key='delivery_rejected_'+update.update_id,text={
  payload_too_large:'Сообщение не доставлено: превышен допустимый размер. Разделите текст на несколько сообщений.',
  unsupported_update:'Сообщение не доставлено: этот формат пока не поддерживается. Пришлите текст, фото, документ или голосовое.',
  before_accept_after:'Сообщение не доставлено: оно отправлено до начала приёма сообщений.',
  future_message:'Сообщение не доставлено: время отправки находится в\u00a0будущем.',
  payload_conflict:'Доставка этой версии сообщения остановлена: данные не совпали с\u00a0ранее сохранёнными.'
 }[reason];
 if(!text)return;
 let result;
 if(ux){
  const resolved=await runtime({operation:'resolve_ux_payload',args:{operation:'notify',notification_key,content:{kind:'plain',text},...(route.kind==='topic'?{topic_key:topic.topic_key}:{})}},ctx);
  if(resolved.ok&&JSON.stringify(resolved.payload.route)===JSON.stringify(route))result=await runtime({operation:'notify',args:{payload:resolved.payload,payload_sha256:resolved.payload_sha256}},ctx);
 }else result=await runtime({operation:'notify',args:{notification_key,text}},ctx);
 await db.run("UPDATE dot_bridge_rejections SET notice_state=:state WHERE update_id=:id AND notice_state='reserved'",{':id':update.update_id,':state':result?.ok===true?'sent':result?.status==='ambiguous'?'ambiguous':'blocked'});
}
