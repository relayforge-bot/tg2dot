import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { bridge, callback, fail, ok, sent } from './bridge.mjs';

const reply = (b, fields = {}) => b.tool('telegram_reply', { action: 'send', event_id: 'e', text: 'hi', ...fields });
const rich = { kind: 'rich', blocks: [{ type: 'paragraph', text: [{ type: 'text', text: 'formatted' }] }] };
const status = (b, action, args = {}) => b.tool('telegram_response_status', { action, event_id: 'e', ...args });

test('concurrent replies reserve once, validate before reservation, allow one edit and sample latency once', async t => {
  const b = await bridge(t);
  await b.seed();
  for (const text of ['', ' ', 'x'.repeat(4001), '\ud800']) assert.equal((await reply(b, { text })).ok, false);
  assert.equal((await reply(b, { action: 'complete' })).error, 'confirmed_reply_required');
  assert.equal(await b.first('SELECT * FROM outbox'), null);
  let reserved;
  b.handlers.sendMessage = async () => {
    reserved = await b.first('SELECT status FROM outbox');
    return ok(sent());
  };
  const attempts = await Promise.all([reply(b), reply(b)]);
  assert.equal(reserved.status, 'sending');
  assert.equal(attempts.find(r => !r.replayed).reply_elapsed_s, 30);
  assert.equal(attempts.find(r => r.replayed).reply_elapsed_s, undefined);
  assert.equal((await reply(b)).replayed, true);
  assert.equal((await reply(b, { text: 'different' })).error, 'reply_already_attempted_with_other_payload');
  const edit = { action: 'complete', text: undefined, content: rich };
  assert.equal((await reply(b, edit)).status, 'sent');
  assert.equal((await reply(b, edit)).replayed, true);
  assert.equal((await reply(b, { action: 'complete', text: 'again' })).ok, false);
  assert.equal(b.by('sendMessage').length, 1);
  assert.equal(b.by('editMessageText').length, 1);
  assert.deepEqual(b.by('editMessageText')[0].body, { chat_id: 42, message_id: 400, text: 'formatted' });
  assert.equal(b.by('getMe').length, 0);
  const snapshot = await b.tool('bridge_status', { event_id: 'e' });
  assert.equal(snapshot.reply_latency.samples, 1);
  assert.equal(snapshot.reply_latency.last_s, 30);
  assert.equal(snapshot.outbox.complete.reply_elapsed_s, null);
});

test('rich text falls back only on definite rejection; uncertain or wrong Telegram returns stay locked', async t => {
  const b = await bridge(t);
  const cases = [
    [() => fail(400, 'Bad Request: unsupported rich format'), 'sent'],
    [() => fail(400, 'Bad Request: topic closed'), 'rejected'],
    [() => fail(503), 'ambiguous'], [() => fail(429), 'rejected'],
    [() => ok(true), 'ambiguous'], [() => ok(sent({ chat: { id: 9 } })), 'ambiguous'],
    [() => ok(sent({ message_thread_id: 2 })), 'ambiguous'], [() => ok(sent({ message_id: 0 })), 'ambiguous'],
    [() => ok(sent({ date: 999 })), 'sent'],
  ];
  for (const [i, [handler, expected]] of cases.entries()) {
    const event_id = 'evt' + i;
    await b.seed(event_id, null, { id: 100 + i });
    b.handlers.sendRichMessage = handler;
    const args = { event_id, text: undefined, content: rich };
    const result = await reply(b, args);
    assert.equal(result.status, expected);
    assert.equal((await reply(b, args)).replayed, true);
    if (i === cases.length - 1) assert.equal(result.reply_elapsed_s, null);
  }
  assert.equal(b.by('sendRichMessage').length, cases.length);
  assert.equal(b.by('sendRichMessage')[0].body.rich_message.blocks[0].text[0], 'formatted');
  assert.equal(b.by('sendMessage').length, 1);
  assert.equal(b.by('sendMessage')[0].body.text, 'formatted');
});

test('typing and drafts are throttled and cannot resume after end, reply or activity ceiling', async t => {
  const b = await bridge(t);
  await b.seed('e', 8);
  const state = async () => JSON.parse((await b.first("SELECT progress_json FROM messages WHERE event_id='e'")).progress_json);
  b.handlers.sendMessageDraft = () => fail(429);
  assert.equal((await status(b, 'begin', { kind: 'draft', text: 'attempt' })).ok, false);
  assert.equal(await state(), null);
  delete b.handlers.sendMessageDraft;
  await status(b, 'begin');
  assert.equal((await state()).expires_at - (await state()).sent_at, 5000);
  assert.equal((await status(b, 'keep')).throttled, true);
  assert.equal(b.by('sendChatAction').length, 1);
  assert.equal(b.by('sendChatAction')[0].body.message_thread_id, 8);
  await status(b, 'begin', { kind: 'draft', text: 'thinking' });
  assert.equal((await state()).expires_at - (await state()).sent_at, 30000);
  assert.equal((await status(b, 'keep')).throttled, true);
  assert.equal(b.by('sendMessageDraft').length, 2);
  assert.equal((await status(b, 'keep', { text: 'x'.repeat(4001) })).ok, false);
  assert.equal((await reply(b)).status, 'sent');
  assert.deepEqual(await state(), { stopped: true, reason: 'reply_reserved' });
  assert.equal((await status(b, 'begin')).error, 'progress_stopped');
  await b.seed('old', null, { id: 3, time: Date.now() - 1800001 });
  assert.equal((await status(b, 'keep', { event_id: 'old' })).error, 'progress_expired');
  await b.seed('other', null, { id: 4 });
  await status(b, 'end', { reason: 'waiting', event_id: 'other' });
  assert.equal((await status(b, 'keep', { event_id: 'other' })).error, 'progress_stopped');
  assert.equal(b.by('sendChatAction').length, 1);
});

test('proactive messages require known open topic and keep a single notification key across routes', async t => {
  const b = await bridge(t);
  const notify = (topic_key, notification_key = 'job_42') => b.tool('telegram_send_owner_message',
    { topic_key, notification_key, text: 'done' });
  assert.equal((await notify('thread:4')).error, 'topic_not_found');
  await b.run("INSERT INTO topics(topic_key,thread_id,is_closed,updated_at) VALUES('thread:4',4,1,1)");
  assert.equal((await notify('thread:4')).error, 'topic_closed');
  assert.equal((await notify('general', 'wrong key')).ok, false);
  assert.equal(b.calls.length, 0);
  await b.run('UPDATE topics SET is_closed=0');
  assert.equal((await notify('thread:4')).status, 'sent');
  assert.equal((await notify('thread:4')).replayed, true);
  assert.equal((await notify('general')).ok, false);
  assert.equal(b.by('sendMessage').length, 1);
  assert.equal(b.by('sendMessage')[0].body.message_thread_id, 4);
  const summary = await b.tool('bridge_status', { notification_key: 'job_42' });
  assert.equal(summary.reply_latency.confirmed, 0);
  assert.equal(summary.outbox.notify.status, 'sent');
});

test('approval binds description, chat, prompt, event and expiry; decision precedes edit and consume is atomic', async t => {
  const b = await bridge(t);
  await b.seed();
  await b.seed('other', null, { id: 11 });
  const description = 'Approve this specific operation';
  const request = fields => b.tool('telegram_request_approval', { event_id: 'e', action: 'request', description, ...fields });
  const consume = (approval_id, fields) => b.tool('telegram_request_approval',
    { action: 'consume', event_id: 'e', approval_id, ...fields });
  assert.equal((await request({ action_hash: 'bad' })).error, 'action_hash_mismatch');
  for (const args of [{ description: ' ' }, { description: '\ud800' }, { description: 'a'.repeat(513) },
    { ttl_seconds: 29 }, { ttl_seconds: 901 }]) assert.equal((await request(args)).ok, false);
  assert.equal(b.calls.length, 0);
  const action_hash = createHash('sha256').update(description).digest('hex');
  const { approval_id, action_hash: returned } = await request({ action_hash });
  assert.equal(returned, action_hash);
  const buttons = b.by('sendMessage')[0].body.reply_markup.inline_keyboard[0];
  assert.deepEqual(buttons.map(k => k.text), ['Approve', 'Decline']);
  const data = buttons[0].callback_data;
  assert.match(data, /^ap:[a-f0-9]{32}:y$/);
  for (const extra of [{ message: undefined, inline_message_id: 'only' }, { from: { id: 2 } },
    { message: sent({ from: { id: 123 }, message_id: 3 }) }, { message: sent({ from: { id: 123 }, chat: { id: 3 } }) },
    { message: sent({ from: { id: 123 }, date: 0 }) }, { message: sent({ from: { id: 456 } }) }]) {
    assert.equal((await b.webhook(callback(data, extra))).status, 200);
  }
  assert.equal((await consume(approval_id)).error, 'approval_pending');
  assert.equal(b.by('editMessageText').length, 0);
  let beforeEdit;
  b.handlers.editMessageText = async () => {
    beforeEdit = (await b.first('SELECT status FROM approvals WHERE approval_id=?', approval_id)).status;
    return ok(true);
  };
  await b.webhook(callback(data));
  assert.equal(beforeEdit, 'approved');
  assert.deepEqual(b.by('editMessageText')[0].body.reply_markup.inline_keyboard, []);
  await b.webhook(callback(buttons[1].callback_data));
  assert.match(b.by('editMessageText').at(-1).body.text, /Approved/);
  assert.equal((await consume(approval_id, { action_hash: 'bad' })).error, 'action_hash_mismatch');
  assert.equal((await consume(approval_id, { event_id: 'other' })).error, 'approval_not_found');
  const results = await Promise.all([consume(approval_id), consume(approval_id)]);
  assert.equal(results.filter(v => v.ok).length, 1);
  assert.equal(results.find(v => !v.ok).error, 'approval_consumed');
  const second = await request({ ttl_seconds: 30 });
  const latest = i => b.by('sendMessage').at(-1).body.reply_markup.inline_keyboard[0][i].callback_data;
  await b.webhook(callback(latest(0)));
  await b.run('UPDATE approvals SET expires_at=1 WHERE approval_id=?', second.approval_id);
  assert.equal((await consume(second.approval_id)).error, 'approval_expired');
  const third = await request();
  await b.webhook(callback(latest(1)));
  assert.equal((await consume(third.approval_id)).error, 'approval_rejected');
  const view = await b.tool('bridge_status', { approval_id });
  assert.equal(view.approval.status, 'consumed');
  assert.equal('nonce' in view.approval, false);
});

test('complete edits the original forum reply, and whitespace-only rich content cannot reserve it', async t => {
  const b = await bridge(t);
  await b.seed('e', 17);
  const content = { kind: 'rich', blocks: [{ type: 'paragraph', text: [{ type: 'text', text: '  ' }] }] };
  assert.equal((await reply(b, { text: undefined, content })).error, 'invalid_content');
  const first = await reply(b);
  assert.equal(b.by('sendMessage')[0].body.message_thread_id, 17);
  const edit = await reply(b, { action: 'complete', text: 'done' });
  assert.equal(edit.status, 'sent');
  assert.equal(edit.telegram_message_id, first.telegram_message_id);
  assert.equal(b.by('editMessageText').length, 1);
});

test('an artifact reservation fences progress even before the progress marker is saved', async t => {
  const b = await bridge(t);
  await b.seed();
  await b.run(`INSERT INTO outbox(op_key,kind,payload_hash,status,created_at,updated_at)
    VALUES('artifact:e','artifact','hash','sending',1,1)`);
  assert.equal((await status(b, 'begin')).error, 'progress_stopped');
  assert.equal(b.calls.length, 0);
});

test('closed topics reject outbound operations before reservation while preserving replays', async t => {
  const b = await bridge(t);
  await b.seed('e', 9);
  await b.run("INSERT INTO topics(topic_key,thread_id,is_closed,updated_at) VALUES('thread:9',9,1,1)");
  assert.equal((await status(b, 'begin')).error, 'topic_closed');
  assert.equal((await b.tool('telegram_request_approval', { event_id: 'e', action: 'request', description: 'Deploy' })).error, 'topic_closed');
  assert.equal((await reply(b)).error, 'topic_closed');
  assert.equal(b.calls.length, 0);
  assert.equal(await b.first('SELECT * FROM outbox'), null);
  assert.equal(await b.first('SELECT * FROM approvals'), null);

  await b.run("UPDATE topics SET is_closed=0 WHERE topic_key='thread:9'");
  const first = await reply(b);
  assert.equal(first.status, 'sent');

  await b.run("UPDATE topics SET is_closed=1 WHERE topic_key='thread:9'");
  assert.equal((await reply(b, { action: 'complete', text: 'edited' })).error, 'topic_closed');
  assert.equal(await b.first("SELECT * FROM outbox WHERE op_key='complete:e'"), null);
  const replayed = await reply(b);
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.telegram_message_id, first.telegram_message_id);
  assert.equal(b.by('sendMessage').length, 1);

  await b.run("UPDATE topics SET is_closed=0 WHERE topic_key='thread:9'");
  const edited = await reply(b, { action: 'complete', text: 'edited' });
  assert.equal(edited.status, 'sent');
  assert.equal(b.by('editMessageText').length, 1);
});

test('first read emits typing in the private topic once and duplicate reads do not renew it',async t=>{
  const b=await bridge(t); await b.seed('e',8);
  assert.equal((await b.tool('telegram_read_message',{event_id:'e'})).ok,true);
  assert.equal(b.by('sendChatAction').length,1);
  assert.deepEqual(b.by('sendChatAction')[0].body,{chat_id:42,message_thread_id:8,action:'typing'});
  await b.tool('telegram_read_message',{event_id:'e'}); assert.equal(b.by('sendChatAction').length,1);
});

test('explicit typing keep renews the background pulse without waiting for a model step',async t=>{
  const b=await bridge(t); await b.seed('e');
  await status(b,'keep',{kind:'typing'});
  assert.equal(b.by('sendChatAction').length,1);
  const deadline=Date.now()+15000;
  while(b.by('sendChatAction').length<2&&Date.now()<deadline) await new Promise(r=>setTimeout(r,50));
  assert.ok(b.by('sendChatAction').length>=2);
  assert.equal((await reply(b)).ok,true);
  const n=b.by('sendChatAction').length;
  await new Promise(r=>setTimeout(r,4500));
  assert.equal(b.by('sendChatAction').length,n);
});
