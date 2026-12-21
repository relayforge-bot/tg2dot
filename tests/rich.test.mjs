import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { compilePlainFallback, compileRichMessage, validateRichContent } from '../src/rich.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/ux-rich-wire.json', import.meta.url)));
const text = value => ({ type: 'text', text: value });
const paragraph = (...items) => ({ type: 'paragraph', text: items });
const rich = (...blocks) => validateRichContent({ kind: 'rich', blocks });
const link = (url, ...children) => ({ type: 'link', url, children });

test('Bot API 10.3 fixture matches both wire and fallback', () => {
  assert.ok(rich(...fixture.blocks));
  assert.deepEqual(compileRichMessage(fixture.blocks), fixture.input);
  assert.equal(compilePlainFallback(fixture.blocks), fixture.plain);
});

test('plain uses UTF-16 length and requires well-formed nonblank text', () => {
  const plain = text => validateRichContent({ kind: 'plain', text });
  assert.ok(plain('😀'.repeat(2000)));
  for (const s of ['😀'.repeat(2000) + 'x', '\uD800', 'a\uDFFF', '', ' \t\n', null]) assert.equal(plain(s), false);
  assert.equal(validateRichContent({ kind: 'plain', text: 'ok', chat_id: 7 }), false);
});

test('strict block fields, headings, code, details and rectangular tables', () => {
  const cell = [text('x')];
  const divider = { type: 'divider' };
  for (const invalid of [
    null, {}, { type: 'unknown' }, { ...divider, text: 'unknown' }, paragraph(), paragraph(text('\uDC00')),
    { type: 'heading', size: 7, text: cell }, { type: 'pre', text: 'a', language: 'a b' },
    { type: 'pre', text: 'a', language: 'a'.repeat(33) },
    { type: 'details', summary: cell, blocks: [divider], is_open: 1 },
    { type: 'list', ordered: true, items: [{ blocks: [] }] },
    { type: 'table', cells: [[cell], [cell, cell]] }, { type: 'table', cells: [Array(9).fill(cell)] },
    { type: 'table', cells: Array(31).fill([cell]) }, { type: 'table', cells: [[]] },
    paragraph({ type: 'code', children: [{ type: 'strong', children: cell }] }),
  ]) assert.equal(rich(invalid), false);
  assert.ok(rich({ type: 'pre', text: 'x', language: 'c++' }));
});

test('links must be HTTPS without credentials, controls or nested links', () => {
  for (const url of ['http://x.org', 'https://u:p@x.org', 'https://@x.org', 'https:///x.org',
    'https://x.org/x y', 'https://x.org/\t', 'javascript:alert(1)', 'https://x.org/\uD800']) {
    assert.equal(rich(paragraph(link(url, text('x')))), false);
  }
  const url = 'https://example.com';
  assert.equal(rich(paragraph(link(url, { type: 'strong', children: [link(url, text('x'))] }))), false);
});

test('node, depth and Unicode scalar budgets apply across the entire message', () => {
  const nodes = Array(99).fill(text('x'));
  assert.ok(rich(paragraph(...nodes)));
  assert.equal(rich(paragraph(...nodes, text('x'))), false);
  let block = paragraph(text('😀'.repeat(16000)));
  assert.ok(rich(block));
  assert.equal(rich(block, paragraph(text('x'))), false);
  for (let n = 0; n < 4; n++) block = { type: 'quote', blocks: [block] };
  assert.ok(rich(block));
  assert.equal(rich({ type: 'quote', blocks: [block] }), false);
});
