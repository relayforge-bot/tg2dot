import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {Buffer} from 'node:buffer';

// Telegram accepts at most 64 URL-safe characters in the private /start
// parameter. 7 + 48 = 55. Neither the owner ID nor the bot token leaves Sender.
const prefix = 'tg2dot_';
const command = '/start ' + prefix;
const lifetime = 900;
const usernameOK = name => typeof name==='string' && /^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(name);
const tag = (data,bot,userId,token) => createHmac('sha256',token)
  .update(JSON.stringify(['tg2dot-start-v1',userId,bot.id,bot.username])).update(data).digest().subarray(0,16);

export const botUrl = bot => usernameOK(bot.username) ? 'https://t.me/'+bot.username : null;

export function pairingLink(bot,userId,token) {
  if (!usernameOK(bot.username)) return {};
  const issued = Math.floor(Date.now()/1000);
  const data = randomBytes(20);
  data.writeUInt32BE(issued,0);
  const payload = prefix + Buffer.concat([data,tag(data,bot,userId,token)]).toString('base64url');
  return {pairing:{url:botUrl(bot)+'?start='+payload,
    challenge:'/start '+payload,expires_at:issued+lifetime}};
}

export function validPairing(challenge,bot,userId,token,now) {
  // The original copy-and-paste fallback still requires an exact observed
  // private message, a short-lived candidate and confirmation in the same dot.
  if (/^dot-probe [A-Za-z0-9_-]{24,80}$/.test(challenge)) return true;
  if (!usernameOK(bot.username) || !challenge.startsWith(command)) return false;
  const payload = challenge.slice(command.length);
  const raw = Buffer.from(payload,'base64url');
  if (raw.length!==36 || raw.toString('base64url')!==payload) return false;
  const issued=raw.readUInt32BE(0);
  return issued<=now+5 && now<issued+lifetime &&
    timingSafeEqual(raw.subarray(20),tag(raw.subarray(0,20),bot,userId,token));
}
