import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { Response } from 'miniflare';
import { bridge, fail, ok, sent } from './bridge.mjs';

const png = '\x89PNG\r\n\x1a\n';
const jpg = '\xff\xd8\xff';
const box = (type, bytes = '') => '\0\0\0' + String.fromCharCode(8 + bytes.length) + type + bytes;
const container = brand => box('ftyp', brand + '\0'.repeat(4)) + box('moov') + box('mdat', 'x');
const mp4 = container('isom');
const opus = 'OggS\0\x02' + '\0'.repeat(20) + '\x01\x13OpusHead\x01' + '\0'.repeat(10);
const pdf = '%PDF-1.5';
const file = (mime_type, content, filename = 'test.bin') => ({
  filename, mime_type, data_base64: Buffer.from(content, 'latin1').toString('base64'),
});
const send = (b, files, caption, event_id = 'e') => b.tool('telegram_send_artifact', { event_id, files, caption });
const read = async (b, attachment_index = 0) => (await (await b.rpc('tools/call', {
  name: 'telegram_read_attachment', arguments: { event_id: 'e', attachment_index },
})).json()).result;

test('read attachment uses only stored IDs, sniffs containers, and never trusts image declarations', async t => {
  const b = await bridge(t);
  await b.seed('e', null, { attachments: [
    { type: 'photo', file_id: 'stored', mime_type: 'image/png', width: 2, height: 3 },
    { type: 'document', file_id: 'other', file_name: 'file.pdf' },
  ] });
  b.handlers.getFile = () => ok({ file_path: 'docs/a.bin' });
  for (const i of [-1, 2]) assert.equal((await read(b, i)).isError, true);
  assert.equal(b.calls.length, 0);
  for (const [bytes, mime] of [[png, 'image/png'], [jpg, 'image/jpeg'], ['GIF89a', 'image/gif'],
    ['RIFF0000WEBP', 'image/webp'], ['RIFF0000WAVE', 'audio/wav'], [opus, 'audio/ogg'], [mp4, 'video/mp4'],
    [container('M4A '), 'audio/mp4'], [container('M4B '), 'audio/mp4'], [container('heic'), 'image/heic'],
    [container('heix'), 'image/heic'], [container('mif1'), 'image/heic'], [container('avif'), 'image/avif'],
    [container('avis'), 'image/avif'], [container('zzzz'), 'application/octet-stream'],
    ['\xff\xfb', 'audio/mpeg'], ['\xff\xeb', 'application/octet-stream'], ['\xff\xf9', 'application/octet-stream'],
    ['ID3', 'audio/mpeg'], ['fLaC', 'audio/flac'], ['\x1a\x45\xdf\xa3', 'video/webm'],
    [pdf, 'application/pdf'], ['<svg/>', 'application/octet-stream']]) {
    b.handlers.download = () => new Response(Buffer.from(bytes, 'latin1'));
    const index = bytes === pdf ? 1 : 0;
    const result = await read(b, index);
    const block = result.content[1];
    const meta = result.structuredContent;
    assert.equal(b.by('getFile').at(-1).body.file_id, index ? 'other' : 'stored');
    assert.equal(meta.attachment_count, 2);
    assert.equal(meta.mime_type, mime);
    assert.equal(meta.byte_size, bytes.length);
    assert.equal(meta.file_id, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), meta);
    const encoded = Buffer.from(bytes, 'latin1').toString('base64');
    if (mime.startsWith('image')) assert.deepEqual(block, { type: 'image', mimeType: mime, data: encoded });
    else assert.deepEqual(block, { type: 'resource', resource: {
      uri: 'tg2dot://attachment/e/' + index, mimeType: mime, blob: encoded,
    } });
  }
});

test('getFile metadata, redirects and streamed bytes enforce the inbound 10 MiB ceiling', async t => {
  const b = await bridge(t);
  await b.seed('e', null, { attachments: [{ type: 'document', file_id: 'x' }] });
  const limit = 10 * 1024 * 1024;
  b.handlers.getFile = () => ok({ file_path: 'file', file_size: limit + 1 });
  assert.equal((await read(b)).structuredContent.error, 'file_too_large');
  assert.equal(b.by('download').length, 0);
  b.handlers.getFile = () => ok({ file_path: 'file' });
  b.handlers.download = () => Response.redirect('https://elsewhere.example.org');
  assert.equal((await read(b)).structuredContent.error, 'redirect');
  b.handlers.download = () => new Response(Buffer.alloc(limit + 1));
  assert.equal((await read(b)).isError, true);
  b.handlers.download = () => new Response(Buffer.alloc(limit));
  const exact = await read(b);
  assert.equal(exact.structuredContent.byte_size, limit);
  assert.equal(exact.content[1].resource.blob.length, 4 * Math.ceil(limit / 3));
});

test('invalid base64, filenames, captions, container and album combinations fail before reservation', async t => {
  const b = await bridge(t);
  await b.seed();
  const image = file('image/png', png);
  const doc = file('application/pdf', pdf);
  const voice = file('audio/ogg', opus);
  for (const files of [[], Array(11).fill(doc), [file('image/jpeg', png)], [file('video/mp4', 'ftyp')],
    [file('audio/ogg', 'OggS...Vorbis')], [file('text/plain', pdf)], [image, doc], [voice, voice], [image, voice],
    ...['', '  ', 'a/b', 'a\\b', 'a\nb', '..'].map(filename => [{ ...image, filename }]),
    ...['', '!!==', 'aG k=', 'aGk', 'aGk===', 'iVBORw0KGgp='].map(data_base64 => [{ ...image, data_base64 }])]) {
    assert.equal((await send(b, files)).ok, false);
  }
  for (const caption of ['', ' \t', '\ud800', '😀'.repeat(513)]) {
    assert.equal((await send(b, [doc], caption)).error, 'invalid_caption');
  }
  const full = file('application/pdf', pdf.padEnd(1048576, '0'));
  assert.equal((await send(b, [full, doc])).error, 'artifact_too_large');
  assert.equal(await b.first('SELECT * FROM outbox'), null);
  assert.equal(b.calls.length, 0);
  assert.equal((await send(b, [full], '😀'.repeat(512))).status, 'sent');
  assert.equal(b.by('sendDocument')[0].body.document.size, 1048576);
});

test('multipart album order determines the durable hash; replay cannot resend or change payload', async t => {
  const b = await bridge(t);
  await b.seed('e', 7);
  const files = [file('image/png', png, 'a.png'), file('video/mp4', mp4, 'b.mp4')];
  const result = await send(b, files, 'album');
  assert.equal(result.status, 'sent');
  assert.equal(result.reply_elapsed_s, 30);
  const body = b.by('sendMediaGroup')[0].body;
  assert.equal(body.chat_id, '42');
  assert.equal(body.message_thread_id, '7');
  assert.equal(body.file_0.name, 'a.png');
  assert.deepEqual(JSON.parse(body.media), [
    { type: 'photo', media: 'attach://file_0', caption: 'album' }, { type: 'video', media: 'attach://file_1' },
  ]);
  const digest = data => createHash('sha256').update(data).digest('hex');
  const expected = digest(JSON.stringify({ kind: 'artifact', eventId: 'e', caption: 'album',
    files: files.map(f => ({ name: f.filename, mime: f.mime_type, sha256: digest(Buffer.from(f.data_base64, 'base64')) })) }));
  assert.equal((await b.first('SELECT payload_hash FROM outbox')).payload_hash, expected);
  assert.equal((await send(b, files, 'album')).replayed, true);
  assert.equal((await send(b, files.reverse(), 'album')).error, 'artifact_already_attempted_with_other_payload');
  assert.equal(b.by('sendMediaGroup').length, 1);
  assert.equal((await b.tool('bridge_status')).reply_latency.samples, 1);
  assert.equal(JSON.parse((await b.first('SELECT progress_json FROM messages')).progress_json).stopped, true);
});

test('all single-file transports, document albums, rejection and uncertain album responses', async t => {
  const b = await bridge(t);
  const doc = file('application/pdf', pdf);
  for (const [i, [files, method]] of [
    [[file('image/jpeg', jpg)], 'sendPhoto'], [[file('video/mp4', mp4)], 'sendVideo'],
    [[file('audio/ogg', opus)], 'sendVoice'], [[doc, doc], 'sendMediaGroup'],
  ].entries()) {
    await b.seed('f' + i, null, { id: 20 + i });
    assert.equal((await send(b, files, undefined, 'f' + i)).status, 'sent');
    assert.equal(b.by(method).length, 1);
  }
  for (const [i, [response, expected]] of [
    [() => ok([sent()]), 'ambiguous'], [() => ok([sent(), sent({ chat: { id: 9 } })]), 'ambiguous'],
    [() => fail(400), 'rejected'], [() => fail(500), 'ambiguous'],
  ].entries()) {
    const id = 'g' + i;
    await b.seed(id, null, { id: 30 + i });
    b.handlers.sendMediaGroup = response;
    assert.equal((await send(b, [doc, doc], undefined, id)).status, expected);
    assert.equal((await send(b, [doc, doc], undefined, id)).replayed, true);
  }
  assert.equal(b.by('sendMediaGroup').length, 5);
});

test('video requires a supported brand and complete top-level boxes; Opus must start the first BOS packet', async t => {
  const b = await bridge(t);
  await b.seed();
  const ftyp = box('ftyp', 'isom0000');
  for (const bytes of [container('M4A '), container('heic'), container('avif'), container('zzzz'),
    box('ftyp', 'isom') + box('moov') + box('mdat', 'x'), ftyp + box('moov'), ftyp + box('mdat', 'moov'),
    ftyp + box('moov') + box('mdat'), ftyp + box('free', box('moov')) + box('mdat', 'x'), mp4.slice(0, -1)]) {
    assert.equal((await send(b, [file('video/mp4', bytes)])).error, 'container_mismatch');
  }
  for (const bytes of [opus.replace('\x02', '\0'), opus.replace('OpusHead', 'xOpusHead'),
    opus.replace('OpusHead\x01', 'OpusHead\0'), opus.replace('\x13', '\x01'),
    opus.replace('OggS\0', 'OggS\x01'), 'OggS' + 'x'.repeat(32) + 'OpusHead']) {
    assert.equal((await send(b, [file('audio/ogg', bytes)])).error, 'opus_required');
  }
  assert.equal(await b.first('SELECT * FROM outbox'), null);
  assert.equal(b.calls.length, 0);
});

test('sendArtifact rejects closed topics before reservation and succeeds after reopening', async t => {
  const b = await bridge(t);
  await b.seed('e', 8);
  await b.run("INSERT INTO topics(topic_key,thread_id,is_closed,updated_at) VALUES('thread:8',8,1,1)");
  assert.equal((await send(b, [file('application/pdf', pdf)])).error, 'topic_closed');
  assert.equal(await b.first('SELECT * FROM outbox'), null);
  assert.equal(b.calls.length, 0);
  await b.run("UPDATE topics SET is_closed=0 WHERE topic_key='thread:8'");
  assert.equal((await send(b, [file('application/pdf', pdf)])).status, 'sent');
  assert.equal(b.by('sendDocument').length, 1);
});

test('paired owner photo webhook delivers attachment event and actual image content',async t=>{
  const b=await bridge(t);
  const {message}=await import('./bridge.mjs');
  await b.subscribe();
  await b.webhook(message(300,{text:undefined,caption:'What is this?',photo:[{file_id:'photo-from-owner',width:640,height:480}]}));
  const event=b.by('event')[0].body;
  assert.equal(event.data.type,'photo');
  const q=await b.tool('telegram_read_message',{event_id:event.eventId});
  assert.equal(q.caption,'What is this?');
  assert.equal(q.attachments[0].attachment_index,0);
  b.handlers.getFile=()=>ok({file_path:'photos/owner.png'});
  b.handlers.download=()=>new Response(Buffer.from(png,'latin1'));
  const result=(await(await b.rpc('tools/call',{name:'telegram_read_attachment',arguments:{event_id:event.eventId,attachment_index:0}})).json()).result;
  assert.equal(result.content[1].type,'image');
  assert.equal(result.content[1].mimeType,'image/png');
  assert.equal(result.content[1].data,Buffer.from(png,'latin1').toString('base64'));
  assert.equal((await b.tool('telegram_read_group_question',{event_id:event.eventId})).ok,false);
});
