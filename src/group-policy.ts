import { getInstallation, type MessageRow } from './db.ts';
export const groupModes = ['off','owner','allowlist','public'] as const;
export type GroupMode = typeof groupModes[number];
export interface Policy { chat_id:number; mode:GroupMode; allowlist_json:string; revision:number; last_command_message_id:number; updated_at:number; context_n:number; context_since:number; intent_mode:'off'|'on'|'test'; intent_since:number }
export interface GroupRoute { event_id:string; chat_id:number; sender_id:number; policy_revision:number; intent_since:number }
export const isGroupMessage = (msg:MessageRow) => msg.message_type === 'group_text' && msg.topic_key.startsWith('group:');
export const getGroupPolicy = (db:D1Database, chat:number) => db.prepare('SELECT * FROM group_policies WHERE chat_id=?').bind(chat).first<Policy>();
export const getGroupRoute = (db:D1Database, event:string) => db.prepare('SELECT * FROM group_questions WHERE event_id=?').bind(event).first<GroupRoute>();
export function allowed(policy:Policy|null, sender:number, owner:number) {
  if(!policy || policy.mode==='off') return false;
  if(policy.mode==='owner') return sender===owner;
  if(policy.mode==='public') return true;
  try { const a=JSON.parse(policy.allowlist_json);return Array.isArray(a) && a.includes(sender); } catch { return false; }
}
export async function authorizedGroupRoute(db:D1Database,msg:MessageRow):Promise<GroupRoute|null> {
  if(!isGroupMessage(msg)) return null;
  const route=await getGroupRoute(db,msg.event_id), inst=await getInstallation(db);
  if(!route || !inst?.owner_chat_id || inst.state!=='active') return null;
  const policy=await getGroupPolicy(db,route.chat_id);
  return policy && policy.revision===route.policy_revision && (!route.intent_since || (policy.intent_mode!=='off' && policy.intent_since===route.intent_since)) && allowed(policy,route.sender_id,inst.owner_chat_id) ? route:null;
}
// Compare revisions and per-chat monotonic command message IDs; stale or replayed commands cannot re-enable a group.
export async function changeGroupPolicy(db:D1Database, chat:number, owner:number, messageId:number, now:number, mode?:GroupMode, member?:{id:number;add:boolean}) {
  const inst=await getInstallation(db);
  if(inst?.state!=='active'||inst.owner_chat_id!==owner) return null;
  const old=await getGroupPolicy(db,chat);
  if(old && old.last_command_message_id>=messageId) return null;
  let ids:number[]=[];try{const a=JSON.parse(old?.allowlist_json??'[]');if(Array.isArray(a))ids=a.filter(Number.isSafeInteger);}catch{return null;}
  if(member) ids=member.add?[...new Set([...ids,member.id])]:ids.filter(id=>id!==member.id);
  if(ids.length>1000) return null;
  const nextMode=mode??old?.mode??'off';
  const change=old?(await db.batch([
    db.prepare("UPDATE group_policies SET mode=?,allowlist_json=?,revision=revision+1,last_command_message_id=?,updated_at=?,context_n=CASE WHEN ?='off' THEN 0 ELSE context_n END,intent_mode=CASE WHEN ?='off' THEN 'off' ELSE intent_mode END WHERE chat_id=? AND revision=? AND last_command_message_id<?")
      .bind(nextMode,JSON.stringify(ids),messageId,now,nextMode,nextMode,chat,old.revision,messageId),
    db.prepare("DELETE FROM group_history WHERE chat_id=? AND EXISTS(SELECT 1 FROM group_policies WHERE chat_id=? AND mode='off' AND last_command_message_id=?)").bind(chat,chat,messageId),
  ]))[0]!:await db.prepare('INSERT OR IGNORE INTO group_policies(chat_id,mode,allowlist_json,last_command_message_id,updated_at) VALUES(?,?,?,?,?)').bind(chat,nextMode,JSON.stringify(ids),messageId,now).run();
  return change.meta.changes===1 ? getGroupPolicy(db,chat):null;
}
