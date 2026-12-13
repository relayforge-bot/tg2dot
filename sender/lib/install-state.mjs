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
export function installState(status, receiver, candidate) {
  const state = (phase, next_action, ...blockers) => ({phase, next_action, blockers});
  if (!status.owner_bound) return state('sender_owner', 'bootstrap_sender_owner');
  if (!status.token_configured) return state('telegram_binding', 'configure_telegram_bot_token', 'token_missing');
  if (!status.telegram_owner_verified) return candidate
    ? state('telegram_binding', 'telegram_bind_test_chat', 'chat_ownership_confirmation_required')
    : state('telegram_binding', 'telegram_inspect_test');
  if (!status.telegram_bridge_receiver_configured) return state('configure', 'configure_fresh_install');
  if (!status.telegram_bridge_secret_configured) return state('receiver', 'configure_shared_secret', 'bridge_secret_missing');
  if (!status.telegram_bridge_active) {
    if (receiver === 'ready') return state('bridge', 'telegram_activate_bridge');
    return state('receiver', receiverActions.get(receiver) ?? 'receiver_status', receiver);
  }
  if (!status.serverless_management_configured) return state('native', 'configure_management_token', 'management_token_confirmation_required');
  if (!status.serverless_management_verified) return state('native', 'telegram_serverless_maintenance.inspect_runtime');
  const native = status.serverless_native_phase;
  switch (native) {
    case 'not_started': return state('native', 'telegram_serverless_native_migration.install');
    case 'prepared': return state('native', 'telegram_serverless_native_migration.deploy');
    case 'deployed': return state('native', 'telegram_serverless_native_migration.activate');
    case 'active': return state('active', null);
    default: return state('native', 'telegram_serverless_native_migration.status', ['paused','deploying','uncertain'].includes(native) ? 'native_' + native : 'native_journal_invalid');
  }
}
