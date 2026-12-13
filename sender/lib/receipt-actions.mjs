import {artifactSchema, decodeArtifact, artifactHash, attachMedia, mediaMatches} from './outbound-media.mjs';
export {ARTIFACT_BODY_LIMIT, MAX_ARTIFACT_BYTES} from './outbound-media.mjs';
import {createHash} from 'node:crypto';
import {telegramApi, telegramBotIdentity, TelegramError} from './telegram.mjs';
import {returnedReplyTargetMatches} from '../serverless/tgcloud/lib/ux-contract.js';
import {validApprovalRequest, validActionHash} from '../serverless/tgcloud/lib/approvals.js';

const object = (properties, required = Object.keys(properties)) => ({type:'object', properties, required, additionalProperties:false});
const receipt = {type:'string', minLength:50, maxLength:2048};
const action_hash = {type:'string', pattern:'^[a-f0-9]{64}$'};
const description = {type:'string', minLength:1, maxLength:512};
const ttl_seconds = {type:'integer', minimum:30, maximum:900};
const annotations = {readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true};
export const receiptActionTools = [
  {name:'telegram_send_artifact', description:'Send one PDF, PNG, JPEG, Ogg Opus voice reply (.ogg), MP4 video, or an ordered album of 2–10 photos/videos or 2–10 PDFs per receipt in the original topic. Optional top-level plain caption (up to 1024 UTF-16 units, no outer whitespace) goes on the first item. Use filename, mime_type and canonical data_base64 for a single file, or album with those fields per part. Maximum 1 MiB total. Never retry an uncertain result.', inputSchema:artifactSchema(receipt), annotations},
  {name:'telegram_request_approval', description:'Request a decision for one exact action per signed receipt. description must be the exact human-readable action including parameters. action_hash is SHA-256 of its UTF-8 bytes. After sending, poll action=status on the same receipt and hash at retry_after_seconds until decided or expires_at_ms, then consume once. Stop on expiry, denial, consumption, uncertainty or error. Only a successful consume returning decision=approve before expiry authorizes that exact action once. An absent response, a sent prompt or arbitrary message text grants no approval.', inputSchema:{...object({receipt,action:{enum:['request','status','consume']},description,action_hash,ttl_seconds},['action','receipt','action_hash']),oneOf:[{properties:{action:{const:'request'}},required:['description','ttl_seconds']},{properties:{action:{enum:['status','consume']}},not:{anyOf:[{required:['description']},{required:['ttl_seconds']}]}}]}, annotations},
];

export function validReceiptAction(name, args) {
  if (typeof args?.receipt!=='string' || args.receipt.length<50 || args.receipt.length>2048) return false;
  const {receipt:_, ...fields} = args;
  if (name==='telegram_send_artifact') return !!decodeArtifact(fields);
  const {action, ...params} = fields;
  return ['status','consume'].includes(action) ? Object.keys(params).length===1 && validActionHash(params.action_hash) : action==='request' && validApprovalRequest(params) && createHash('sha256').update(params.description).digest('hex')===params.action_hash;
}

async function sendArtifact(files, route, {bound,proof,token,fetcher,current}) {
  const form=new FormData();
  form.set('chat_id',String(bound.chat_id));
  if(route.kind==='topic') form.set('message_thread_id',String(route.thread_id));
  form.set('reply_parameters',JSON.stringify({message_id:proof.message_id,allow_sending_without_reply:false}));
  const method = attachMedia(form, files);
  try {
    const bot=await telegramBotIdentity(token,fetcher);
    if(bot.id!==bound.bot_id)return {ok:false,status:'rejected',code:'bot_identity_changed'};
    await current();
    const response = await telegramApi(token, method, form, fetcher);
    const all = files.length > 1 ? response : [response];
    const matches = (sent, i) => mediaMatches(sent, files[i]) &&
      Number.isSafeInteger(sent.message_id) && sent.message_id > 0 &&
      sent.from?.id === bound.bot_id && sent.from.is_bot === true &&
      sent.chat?.id === bound.chat_id && sent.chat.type === 'private' &&
      (route.kind === 'topic' ? sent.message_thread_id === route.thread_id :
        sent.message_thread_id === undefined && sent.is_topic_message !== true) &&
      returnedReplyTargetMatches(sent, proof.message_id, bound.chat_id, route);
    if (Array.isArray(all) && all.length === files.length && all.every(matches) &&
        new Set(all.map(m => m.message_id)).size === all.length &&
        (all.length === 1 || (typeof all[0].media_group_id === 'string' && all[0].media_group_id.length > 0 &&
          all.every(m => m.media_group_id === all[0].media_group_id)))) {
      return {ok:true,status:'sent',telegram_message_id:all[0].message_id,
        ...(all.every(m=>Number.isSafeInteger(m.date)&&m.date>0)?{telegram_sent_at_s:Math.max(...all.map(m=>m.date))}:{})};
    }
  } catch(error) {
    if(error instanceof TelegramError && error.httpStatus)return {ok:false,status:'rejected',code:error.code};
  }
  return {ok:false,status:'ambiguous',code:'telegram_response_uncertain'};
}

export async function runReceiptAction(name,args,runtime,ctx) {
  if(!runtime || !validReceiptAction(name,args))return {ok:false,code:runtime?'invalid_runtime_arguments':'native_ux_route_required'};
  const {receipt:_,action,...params}=args;
  let operation, wire, uploadArtifact;
  if(name==='telegram_send_artifact') {
    operation='artifact';
    const files=decodeArtifact(params);
    wire={artifact_hash:artifactHash(files)};
    uploadArtifact=route=>sendArtifact(files,route,ctx);
  } else {
    operation={request:'approval',status:'approval_status',consume:'consume_approval'}[action];
    wire=params;
  }
  const {db,userId,bound,proof,now}=ctx;
  const remote=await runtime.route(operation,wire,{db,userId,bound,proof,now,uploadArtifact});
  return remote.handled?remote.result:{ok:false,code:'native_ux_route_required'};
}
