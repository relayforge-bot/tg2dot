type TextNode = { type: 'text'; text: string };
export type Inline = TextNode
  | { type: 'strong' | 'emphasis'; children: Inline[] }
  | { type: 'code'; children: TextNode[] }
  | { type: 'link'; url: string; children: Inline[] };
export type Block =
  | { type: 'paragraph'; text: Inline[] }
  | { type: 'heading'; size: 1 | 2 | 3 | 4 | 5 | 6; text: Inline[] }
  | { type: 'list'; ordered: boolean; items: { blocks: Block[] }[] }
  | { type: 'pre'; text: string; language?: string }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'divider' }
  | { type: 'table'; cells: Inline[][][] }
  | { type: 'details'; summary: Inline[]; blocks: Block[]; is_open: boolean };

export type RichContent = { kind: 'plain'; text: string } | { kind: 'rich'; blocks: Block[] };

type ObjectNode = Record<string, unknown>;
const object = (v: unknown): v is ObjectNode => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: ObjectNode, ...keys: string[]) => Object.keys(v).every(k => keys.includes(k));
const sequence = (v: unknown, check: (item: unknown) => boolean, max = 100) =>
  Array.isArray(v) && v.length > 0 && v.length <= max && Array.from(v).every(check);

const safeLink = (url: string) => /^https:\/\/[^/@?#]+(?:[/?#]|$)/i.test(url) &&
  !/[\s\p{Cc}\\]/u.test(url) && URL.canParse(url);

export function validateRichContent(value: unknown): value is RichContent {
  let nodes = 0, remaining = 16000;
  function text(v: unknown): v is string {
    return typeof v === 'string' && v.length > 0 && v.length <= remaining * 2 &&
      !/[\uD800-\uDFFF]/u.test(v) && (remaining -= [...v].length) >= 0;
  }
  function inlines(items: unknown, depth: number, linked = false, code = false): boolean {
    return depth <= 6 && sequence(items, v => {
      if (!object(v) || ++nodes > 100) return false;
      if (v.type === 'text') return only(v, 'type', 'text') && text(v.text);
      if (code) return false;
      if (v.type === 'link') return !linked && only(v, 'type', 'url', 'children') &&
        text(v.url) && safeLink(v.url) && inlines(v.children, depth + 1, true);
      return (v.type === 'strong' || v.type === 'emphasis' || v.type === 'code') &&
        only(v, 'type', 'children') && inlines(v.children, depth + 1, linked, v.type === 'code');
    });
  }
  function blocks(items: unknown, depth: number): boolean {
    return depth <= 6 && sequence(items, v => {
      if (!object(v) || ++nodes > 100) return false;
      const inline = (items: unknown) => inlines(items, depth + 1);
      const nested = (items: unknown) => blocks(items, depth + 1);
      switch (v.type) {
        case 'paragraph': return only(v, 'type', 'text') && inline(v.text);
        case 'heading': return only(v, 'type', 'text', 'size') &&
          [1, 2, 3, 4, 5, 6].some(n => n === v.size) && inline(v.text);
        case 'pre': return only(v, 'type', 'text', 'language') && text(v.text) &&
          (!('language' in v) || (text(v.language) && /^[A-Za-z0-9_+-]{1,32}$/.test(v.language)));
        case 'divider': return only(v, 'type');
        case 'quote': return only(v, 'type', 'blocks') && nested(v.blocks);
        case 'details': return only(v, 'type', 'summary', 'is_open', 'blocks') &&
          typeof v.is_open === 'boolean' && inline(v.summary) && nested(v.blocks);
        case 'list': return only(v, 'type', 'ordered', 'items') && typeof v.ordered === 'boolean' &&
          sequence(v.items, item => object(item) && only(item, 'blocks') && ++nodes <= 100 && nested(item.blocks));
        case 'table': {
          const rows = v.cells;
          return only(v, 'type', 'cells') && Array.isArray(rows) && sequence(rows, row =>
            Array.isArray(row) && row.length === rows[0].length && sequence(row, inline, 8), 30);
        }
        default: return false;
      }
    });
  }
  if (!object(value)) return false;
  if (value.kind === 'plain') return only(value, 'kind', 'text') &&
    text(value.text) && value.text.length <= 4000 && !!value.text.trim();
  return value.kind === 'rich' && only(value, 'kind', 'blocks') && blocks(value.blocks, 1);
}

function wireText(items: Inline[]): unknown[] {
  return items.map(item => {
    if (item.type === 'text') return item.text;
    const text = wireText(item.children);
    if (item.type === 'link') return { type: 'url', url: item.url, text };
    return { type: { strong: 'bold', emphasis: 'italic', code: 'code' }[item.type], text };
  });
}

function wireBlocks(blocks: Block[]): unknown[] {
  return blocks.map(b => {
    switch (b.type) {
      case 'paragraph': case 'heading': return { ...b, text: wireText(b.text) };
      case 'quote': return { type: 'blockquote', blocks: wireBlocks(b.blocks) };
      case 'details': return { type: b.type, summary: wireText(b.summary),
        blocks: wireBlocks(b.blocks), ...(b.is_open && { is_open: true }) };
      case 'list': return { type: b.type, items: b.items.map((item, i) => ({
        ...(b.ordered && { type: '1', value: i + 1 }), blocks: wireBlocks(item.blocks),
      })) };
      case 'table': return { type: b.type, cells: b.cells.map(row =>
        row.map(cell => ({ text: wireText(cell), align: 'left', valign: 'top' }))) };
      default: return b;
    }
  });
}

export const compileRichMessage = (blocks: Block[]) => ({ skip_entity_detection: true, blocks: wireBlocks(blocks) });

const plainText = (items: Inline[]): string => items.map(i => i.type === 'text' ? i.text :
  plainText(i.children) + (i.type === 'link' ? ` (${i.url})` : '')).join('');

export function compilePlainFallback(blocks: Block[], separator = '\n\n'): string {
  return blocks.map(b => {
    switch (b.type) {
      case 'paragraph': case 'heading': return plainText(b.text);
      case 'pre': return b.text;
      case 'divider': return '—';
      case 'quote': return compilePlainFallback(b.blocks).replace(/^/gm, '> ');
      case 'details': return plainText(b.summary) + '\n' + compilePlainFallback(b.blocks);
      case 'table': return b.cells.map((row, i) => `Строка ${i + 1}: ${row.map(plainText).join(' | ')}`).join('\n');
      case 'list': return b.items.map((item, i) => (b.ordered ? `${i + 1}. ` : '• ') +
        compilePlainFallback(item.blocks, '\n').replaceAll('\n', '\n  ')).join('\n');
    }
  }).join(separator);
}
