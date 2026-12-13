import {nativeWindow} from './setup-access.mjs';
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {Buffer} from 'node:buffer';

const receiverActions = new Map([
  ['subscription_missing', 'subscribe_telegram_message'],
  ['not_armed', 'arm_receiver'],
  ['callback_transport_unavailable', 'receiver_status'],
  ['ready', 'telegram_activate_bridge'],
]);

export async function receiverInstallState(receiverUrl, secret, fetcher = fetch) {
  const nonce = randomBytes(32).toString('hex');
  try {
    const response = await fetcher(new URL('/bridge/install-state', receiverUrl).href, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(4000),
      headers: {'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret},
      body: JSON.stringify({nonce}),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return 'receiver_status_unavailable';
    }
    const reader = response.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 512) {
        await reader.cancel();
        return 'receiver_status_unverified';
      }
      parts.push(value);
    }
    const {state, nonce: echoed} = JSON.parse(Buffer.concat(parts).toString('utf8'));
    const signature = response.headers.get('X-Dot-Install-State');
    if (echoed !== nonce || !receiverActions.has(state) || !/^[a-f0-9]{64}$/.test(signature)) return 'receiver_status_unverified';
    const expected = createHmac('sha256', secret).update('dot-install-state-v1.' + nonce + '.' + state).digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? state : 'receiver_status_unverified';
  } catch (error) {
    return error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'upstream_timeout' : 'receiver_status_unavailable';
  }
}

// Read-only progress projection. A local activation record proves that Receiver
// readiness was signed at installation. It is not an ongoing health check.
export function installState(status, receiver, candidate, resultCode) {
  const state = (phase, next_action, ...blockers) => ({phase, next_action, blockers});
  const native = status.serverless_native_phase ?? 'not_started';
  const window = nativeWindow(native, resultCode);
  if ((status.telegram_bridge_bound || native!=='not_started') &&
      (!status.owner_bound || !status.telegram_owner_verified || !status.telegram_bridge_active ||
       !status.token_configured || status.telegram_token_format_valid===false || !status.telegram_bridge_secret_configured)) {
    return state('native','review_existing_installation','existing_binding_mismatch');
  }
  if (window === 'inspect') return state('native','telegram_serverless_native_migration.status','native_' + native);
  if (window === 'closed') {
    if (native === 'active' && !resultCode && status.serverless_management_verified &&
        (status.serverless_runtime_mode===undefined || status.serverless_runtime_mode==='active') &&
        (status.serverless_native_revision===undefined || status.serverless_native_revision===1)) return state('active',null);
    const blocker = native==='paused' ? 'native_paused' : native==='active' ? 'native_activation_review_required' : 'native_journal_review_required';
    return state('native','review_existing_installation',blocker);
  }
  if (!status.owner_bound) return state('sender_owner', 'bootstrap_sender_owner');
  if (!status.token_configured) return state('telegram_binding', 'configure_telegram_bot_token', 'token_missing');
  if (status.telegram_token_format_valid===false) return state('telegram_binding','configure_telegram_bot_token','token_format_invalid');
  if (!status.telegram_owner_verified) return candidate
    ? state('telegram_binding', 'telegram_pair_owner', 'chat_ownership_confirmation_required')
    : state('telegram_binding', 'telegram_health');
  if (!status.telegram_bridge_receiver_configured && !status.telegram_bridge_bound) return state('configure', 'configure_fresh_install');
  if (!status.telegram_bridge_secret_configured) return state('receiver', 'configure_shared_secret', 'bridge_secret_missing');
  // Check the two secrets while Receiver is still private. A resumed base
  // bridge goes through exactly the same inspection on the existing Sender.
  const stage=status.telegram_bridge_active?'native':'configure';
  if (!status.serverless_management_configured) return state(stage,'configure_management_token','management_token_confirmation_required');
  if (!status.serverless_management_verified) {
    const problem=status.serverless_management_status_code;
    if (['serverless_access_rejected','serverless_bot_identity_mismatch','serverless_management_secret_missing_or_invalid'].includes(problem)) {
      return state(stage,'configure_management_token',problem);
    }
    return state(stage,'telegram_serverless_maintenance.inspect_runtime',...(problem?[problem]:[]));
  }
  if (!status.telegram_bridge_receiver_configured) return state('native','review_existing_installation','existing_binding_mismatch');
  if (!status.telegram_bridge_active) {
    if (receiver === 'ready') return state('bridge', 'telegram_activate_bridge');
    return state('receiver', receiverActions.get(receiver) ?? 'receiver_status', receiver);
  }
  return state('native', 'telegram_serverless_native_migration.install');
}

// Machine-readable ownership of the current step. A normal message can provide
// the first live delivery sample later. Setup never requires a synthetic send.
export function onboarding(snapshot) {
  const {next_action, phase} = snapshot.install_state;
  const secret = next_action==='configure_telegram_bot_token' ? 'TELEGRAM_BOT_TOKEN'
    : next_action==='configure_management_token' ? 'TGCLOUD_MANAGEMENT_TOKEN' : null;
  const fields=secret?[secret]:[];
  if(secret==='TELEGRAM_BOT_TOKEN' && (snapshot.serverless_management_configured===false ||
      snapshot.serverless_management_status_code==='serverless_management_secret_missing_or_invalid')){
    fields.push('TGCLOUD_MANAGEMENT_TOKEN');
  }
  const actor = phase==='active' ? 'none'
    : secret||next_action==='telegram_pair_owner' ? 'owner'
    : next_action==='review_existing_installation' ? 'review'
    : ['telegram_activate_bridge','telegram_serverless_native_migration.install'].includes(next_action)
      ? 'platform' : 'dot';
  return {
    actor, endpoint:'/mcp', ...(secret ? {secret_name:secret,secret_names:fields} : {}),
    ...(fields.includes('TGCLOUD_MANAGEMENT_TOKEN')?{management_consent_required:true}:{}),
    test_message_required:false,
    first_reply_confirmed:phase==='active'&&snapshot.reply_latency?.confirmed>0,
  };
}
