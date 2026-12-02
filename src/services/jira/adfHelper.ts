import { parseDocument, DomUtils } from 'htmlparser2';

/**
 * Atlassian Document Format (ADF) converter helpers.
 * Translates between Jira Cloud's structured ADF format and HTML / Plain Text used by Freshservice.
 */

const SAFE_LINK = /^(?:https?:|mailto:|tel:)/i;

/** ISO date (YYYY-MM-DD) from an ADF epoch-millisecond timestamp; the raw value if it is not a valid date. */
function adfDate(timestamp: unknown): string {
  const date = new Date(Number(timestamp));
  return timestamp !== '' && timestamp != null && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : String(timestamp ?? '');
}

/** Plain-text form of inline ADF nodes; undefined for anything that is not inline. */
function inlineText(node: any): string | undefined {
  const attrs = node.attrs || {};
  switch (node.type) {
    case 'text': {
      const text = String(node.text ?? '');
      const href = String(node.marks?.find((m: any) => m.type === 'link')?.attrs?.href || '');
      return text && SAFE_LINK.test(href) && href !== text ? `${text} (${href})` : text;
    }
    case 'mention':
      return String(attrs.text || (attrs.id ? `@${attrs.id}` : '@unknown'));
    case 'emoji':
      return String(attrs.text || attrs.shortName || '');
    case 'inlineCard':
      return String(attrs.url || '');
    case 'status':
      return `[${attrs.text ?? ''}]`;
    case 'date':
      return adfDate(attrs.timestamp);
    case 'hardBreak':
      return '\n';
    default:
      return undefined;
  }
}

/** Child blocks one per line; inline children are concatenated. */
function childrenText(node: any): string {
  let result = '';
  for (const child of Array.isArray(node.content) ? node.content : []) {
    const text = adfToText(child);
    // An empty paragraph keeps its blank line, as before.
    result += inlineText(child) === undefined ? `${text.replace(/\n$/, '')}\n` : text;
  }
  return result;
}

export function adfToText(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const inline = inlineText(node);
  if (inline !== undefined) return inline;

  switch (node.type) {
    case 'mediaSingle': {
      const media = node.content?.find((c: any) => c.type === 'media');
      return `[Image: ${mediaLabel(media)}]\n`;
    }
    case 'media':
      return `[Image: ${mediaLabel(node)}]\n`;
    case 'blockCard':
      return node.attrs?.url ? `${node.attrs.url}\n` : '';
    case 'rule':
      return '---';
    case 'codeBlock':
      return (node.content || []).map((c: any) => c.text || '').join('');
    case 'bulletList':
    case 'orderedList': {
      let order = Math.trunc(Number(node.attrs?.order)) || 1;
      return (node.content || []).map((item: any) => {
        const prefix = node.type === 'bulletList' ? '- ' : `${order++}. `;
        // Continuation lines (including nested lists) are indented two spaces per level.
        return prefix + adfToText(item).split('\n').join('\n  ');
      }).join('\n');
    }
    case 'table':
      return (node.content || []).map(adfToText).join('\n');
    case 'tableRow':
      return (node.content || []).map((cell: any) => adfToText(cell).replace(/\n+/g, ' ')).join(' | ');
    default:
      return childrenText(node).trim();
  }
}

export function adfToHtml(node: any): string {
  if (!node) return '';
  if (typeof node === 'string') return node;

  if (node.type === 'text') {
    let text = escapeHtml(node.text || '');
    if (node.marks && Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (mark.type === 'strong') text = `<strong>${text}</strong>`;
        else if (mark.type === 'em') text = `<em>${text}</em>`;
        else if (mark.type === 'code') text = `<code>${text}</code>`;
        else if (mark.type === 'strike') text = `<del>${text}</del>`;
        else if (mark.type === 'underline') text = `<u>${text}</u>`;
        else if (mark.type === 'link' && SAFE_LINK.test(String(mark.attrs?.href || ''))) {
          text = `<a href="${escapeHtml(String(mark.attrs.href))}">${text}</a>`;
        }
      }
    }
    return text;
  }

  const innerHtml = node.content ? node.content.map(adfToHtml).join('') : '';

  switch (node.type) {
    case 'doc':
      return innerHtml;
    case 'paragraph':
      return `<p>${innerHtml || '<br/>'}</p>`;
    case 'heading': {
      const level = Math.min(6, Math.max(1, Math.trunc(Number(node.attrs?.level)) || 2));
      return `<h${level}>${innerHtml}</h${level}>`;
    }
    case 'bulletList':
      return `<ul>${innerHtml}</ul>`;
    case 'orderedList':
      return `<ol${node.attrs?.order ? ` start="${Number(node.attrs.order)}"` : ''}>${innerHtml}</ol>`;
    case 'listItem':
      return `<li>${innerHtml}</li>`;
    case 'codeBlock':
      return `<pre><code>${innerHtml}</code></pre>`;
    case 'blockquote':
      return `<blockquote>${innerHtml}</blockquote>`;
    case 'hardBreak':
      return '<br/>';
    case 'rule':
      return '<hr/>';
    case 'table':
      return `<table><tbody>${innerHtml}</tbody></table>`;
    case 'tableRow':
      return `<tr>${innerHtml}</tr>`;
    case 'tableCell':
    case 'tableHeader': {
      const tag = node.type === 'tableHeader' ? 'th' : 'td';
      return `<${tag} colspan="${Number(node.attrs?.colspan) || 1}" rowspan="${Number(node.attrs?.rowspan) || 1}">${innerHtml}</${tag}>`;
    }
    case 'mention':
      return escapeHtml(String(node.attrs?.text || (node.attrs?.id ? `@${node.attrs.id}` : '@unknown')));
    case 'emoji':
      return escapeHtml(String(node.attrs?.text || node.attrs?.shortName || ''));
    case 'inlineCard':
    case 'blockCard': {
      const url = String(node.attrs?.url || '');
      return /^https?:/i.test(url) ? `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>` : escapeHtml(url);
    }
    case 'status':
      return escapeHtml(`[${node.attrs?.text ?? ''}]`);
    case 'date':
      return escapeHtml(adfDate(node.attrs?.timestamp));
    case 'mediaSingle': {
      const media = node.content?.find((c: any) => c.type === 'media');
      return `<p><em>[Image: ${escapeHtml(mediaLabel(media))}]</em></p>`;
    }
    case 'media':
      return `<em>[Image: ${escapeHtml(mediaLabel(node))}]</em>`;
    default:
      return innerHtml;
  }
}

export function textToAdf(text: string): any {
  if (!text) {
    return {
      type: 'doc',
      version: 1,
      content: []
    };
  }

  const lines = text.split('\n');
  const paragraphs = lines.map(line => ({
    type: 'paragraph',
    content: line.trim() ? [{ type: 'text', text: line }] : []
  }));

  return {
    type: 'doc',
    version: 1,
    content: paragraphs
  };
}

type HtmlNode = ReturnType<typeof parseDocument>['children'][number];
function isHtmlElement(node: HtmlNode): node is Extract<HtmlNode, { attribs: Record<string, string> }> {
  return 'attribs' in node;
}

type AdfNode = { type: string; text?: string; attrs?: Record<string, any>; marks?: AdfMark[]; content?: AdfNode[] };
type AdfMark = { type: string; attrs?: Record<string, any> };
const blockTags = new Set(['p', 'div', 'section', 'article', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'hr', 'table']);
const ignoredTags = new Set(['script', 'style', 'iframe', 'object', 'head']);

/** Convert provider HTML descriptions to ADF, retaining supported structure and marks. */
export function htmlToAdf(html: string): any {
  return { type: 'doc', version: 1, content: htmlBlocks(parseDocument(html).children) };
}

/** Descriptions may also come from plain-text fields or mapping defaults. */
export function descriptionToAdf(description: string): any {
  return isHtmlDescription(description)
    ? htmlToAdf(description) : textToAdf(description);
}

function isHtmlDescription(description: string): boolean {
  return /<\/?(?:p|div|span|br|strong|b|em|i|u|s|strike|del|a|h[1-6]|ul|ol|li|blockquote|pre|code|hr|table|tbody|thead|tr|td|th|img|section|article)\b[^>]*>/i.test(description);
}

/**
 * Stable comparison of the structure/formatting supported by our description converter.
 * Ignores equivalent HTML wrappers and mark order, retaining text, links, lists,
 * tables and code whitespace. Raw provider HTML remains available in snapshots.
 */
export function normalizeDescription(description: string = ''): string {
  // Creation markers are bookkeeping that is removed after linking, so they never count as a change.
  const input = stripCreationMarkersHtml(description).replace(/\r\n?/g, '\n');
  const html = isHtmlDescription(input) ? parseDocument(input) : undefined;
  const content = normalizeDescriptionNodes(html ? htmlBlocks(html.children) : textToAdf(input).content);
  // An entirely empty editor document may be returned as no nodes or an empty paragraph.
  const nonempty = content.some(node => node.type !== 'paragraph' || node.content?.length);
  const images = html ? DomUtils.findAll(node => node.name === 'img', html.children).map(node => {
    // Attachment identities survive rotating signed download URLs when data-id is present.
    return node.attribs['data-id'] || stableImageUrl(node.attribs.src || '');
  }) : [];
  return JSON.stringify({ content: nonempty ? content : [], images });
}

/**
 * True when `proposed` (a Jira description rendered for Freshworks) is only the engine's own lossy rendering of
 * the Freshworks description `target` (JFSHD-100, project pitfalls §3). A Freshworks -> Jira write whose image
 * transfer was skipped or failed stores each `<img>` as an unmarked "[Image: <alt or attached>]" text node
 * (`htmlInlines`), and `adfToHtml` renders it back as plain text. Writing that to Freshworks carries no Jira change
 * and would only replace the images with text. Both sides take the same HTML -> ADF -> HTML round trip, which
 * leaves Jira-rendered HTML as it is and turns `<img>` tags (also those `restoreOmittedImages` put back) into that
 * text. A real Jira media node renders as `<em>[Image: …]</em>` and never matches; neither does any text or
 * formatting edit. Without an `<img>` in the target the result is always false, so literal "[Image: …]" text typed
 * next to a description without images stays an edit.
 */
export function isLossyImageRendering(proposed: string, target: string): boolean {
  if (!/<img\b/i.test(target)) return false;
  const lossy = (html: string) => normalizeDescription(adfToHtml(descriptionToAdf(html)));
  return lossy(target) === lossy(proposed);
}

function stableImageUrl(src: string): string {
  try {
    const url = new URL(src);
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:token|jwt|signature|expires|policy|key-pair-id|x-amz-.+|x-goog-.+)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.toString();
  } catch {
    return src;
  }
}

function normalizeDescriptionNodes(nodes: AdfNode[]): AdfNode[] {
  const result: AdfNode[] = [];
  for (const node of nodes) {
    const normalized: AdfNode = { type: node.type };
    if (node.text !== undefined) normalized.text = node.text;
    if (node.attrs) normalized.attrs = Object.fromEntries(Object.entries(node.attrs).sort(([a], [b]) => a.localeCompare(b)));
    if (node.marks?.length) normalized.marks = [...node.marks].sort((a, b) => a.type.localeCompare(b.type));
    if (node.content) {
      normalized.content = normalizeDescriptionNodes(node.content);
      // Empty paragraphs are rendered as <p><br/></p> by adfToHtml.
      if (node.type === 'paragraph' && normalized.content.length === 1 && normalized.content[0].type === 'hardBreak') normalized.content = [];
    }
    const previous = result.at(-1);
    if (normalized.type === 'text' && previous?.type === 'text' && JSON.stringify(previous.marks) === JSON.stringify(normalized.marks)) {
      previous.text += normalized.text || '';
    } else {
      result.push(normalized);
    }
  }
  return result;
}

function htmlInlines(nodes: HtmlNode[], marks: AdfMark[] = []): AdfNode[] {
  return nodes.flatMap((node): AdfNode[] => {
    if (node.type === 'text') {
      const text = node.data.replace(/[\t\r\n ]+/g, ' ');
      // ADF code marks cannot be combined with strong/em/underline/strike.
      const allowed = marks.some(mark => mark.type === 'code') ? marks.filter(mark => ['code', 'link'].includes(mark.type)) : marks;
      return text ? [{ type: 'text', text, ...(allowed.length ? { marks: allowed } : {}) }] : [];
    }
    if (!isHtmlElement(node) || ignoredTags.has(node.name)) return [];
    if (node.name === 'br') return [{ type: 'hardBreak' }];
    if (node.name === 'img') return [{ type: 'text', text: `[Image: ${node.attribs.alt || 'attached'}]` }];
    return htmlInlines(node.children, htmlMarks(node, marks));
  });
}

function htmlMarks(node: Extract<HtmlNode, { attribs: Record<string, string> }>, marks: AdfMark[]): AdfMark[] {
  const markType: Record<string, string> = { b: 'strong', strong: 'strong', i: 'em', em: 'em', u: 'underline', s: 'strike', strike: 'strike', del: 'strike', code: 'code' };
  let next = [...marks];
  const type = markType[node.name];
  if (type && !next.some(mark => mark.type === type)) next.push({ type });
  const style = node.attribs.style || '';
  for (const [pattern, styleMark] of [
    [/font-weight\s*:\s*(?:bold|[6-9]00)\b/i, 'strong'],
    [/font-style\s*:\s*italic\b/i, 'em'],
    [/text-decoration(?:-line)?\s*:[^;]*\bunderline\b/i, 'underline'],
    [/text-decoration(?:-line)?\s*:[^;]*\bline-through\b/i, 'strike']
  ] as const) {
    if (pattern.test(style) && !next.some(mark => mark.type === styleMark)) next.push({ type: styleMark });
  }
  if (node.name === 'a' && /^(?:https?:|mailto:|tel:)/i.test(node.attribs.href || '')) {
    next = next.filter(mark => mark.type !== 'link');
    next.push({ type: 'link', attrs: { href: node.attribs.href } });
  }
  return next;
}

/** Group inline runs into paragraphs so block elements never become literal tag text. */
function htmlBlocks(nodes: HtmlNode[], marks: AdfMark[] = []): AdfNode[] {
  const blocks: AdfNode[] = [];
  let pending: HtmlNode[] = [];
  const flush = () => {
    const content = htmlInlines(pending, marks);
    if (content.some(node => node.type !== 'text' || node.text?.trim())) blocks.push({ type: 'paragraph', content });
    pending = [];
  };
  for (const node of nodes) {
    if (!isHtmlElement(node) || (!blockTags.has(node.name) && !ignoredTags.has(node.name))) {
      pending.push(node);
      continue;
    }
    flush();
    if (ignoredTags.has(node.name)) continue;
    const children = node.children;
    const childMarks = htmlMarks(node, marks);
    if (['p', 'div', 'section', 'article', 'li'].includes(node.name)) {
      const content = htmlBlocks(children, childMarks);
      blocks.push(...(content.length ? content : [{ type: 'paragraph', content: [] }]));
    } else if (/^h[1-6]$/.test(node.name)) {
      blocks.push({ type: 'heading', attrs: { level: Number(node.name[1]) }, content: htmlInlines(children, childMarks) });
    } else if (node.name === 'ul' || node.name === 'ol') {
      const items = children.filter(child => isHtmlElement(child) && child.name === 'li').map(child => {
        const content = htmlBlocks(DomUtils.getChildren(child), childMarks);
        if (content[0]?.type !== 'paragraph') content.unshift({ type: 'paragraph', content: [] });
        return { type: 'listItem', content };
      });
      if (items.length) blocks.push({ type: node.name === 'ul' ? 'bulletList' : 'orderedList', ...(node.name === 'ol' ? { attrs: { order: Math.max(1, parseInt(node.attribs.start, 10) || 1) } } : {}), content: items });
    } else if (node.name === 'pre') {
      const text = DomUtils.textContent(node);
      blocks.push({ type: 'codeBlock', content: text ? [{ type: 'text', text }] : [] });
    } else if (node.name === 'blockquote') {
      const content = htmlBlocks(children, childMarks);
      blocks.push({ type: 'blockquote', content: content.length ? content : [{ type: 'paragraph', content: [] }] });
    } else if (node.name === 'hr') {
      blocks.push({ type: 'rule' });
    } else if (node.name === 'table') {
      // Only direct rows (or rows inside a section), never rows from nested tables.
      const rows = children.flatMap(child => isHtmlElement(child) && ['tbody', 'thead', 'tfoot'].includes(child.name) ? child.children : [child]);
      const content = rows.filter(row => isHtmlElement(row) && row.name === 'tr').map(row => ({
        type: 'tableRow', content: DomUtils.getChildren(row).filter(cell => isHtmlElement(cell) && ['td', 'th'].includes(cell.name)).map(cell => {
          if (!isHtmlElement(cell)) throw new Error('Expected table cell');
          const cellContent = htmlBlocks(cell.children, htmlMarks(cell, childMarks));
          return { type: cell.name === 'th' ? 'tableHeader' : 'tableCell', attrs: { colspan: Math.max(1, parseInt(cell.attribs.colspan, 10) || 1), rowspan: Math.max(1, parseInt(cell.attribs.rowspan, 10) || 1) }, content: cellContent.length ? cellContent : [{ type: 'paragraph', content: [] }] };
        })
      })).filter(row => row.content.length);
      if (content.length) blocks.push({ type: 'table', attrs: { isNumberColumnEnabled: false, layout: 'default' }, content });
    }
  }
  flush();
  return blocks;
}

/** Label for a media node: filename (alt), else id, else 'attached'. */
function mediaLabel(media: any): string {
  return String(media?.attrs?.alt || media?.attrs?.id || 'attached');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/** Recovery marker appended to a remote creation until its link is durable (see creationRecovery.ts). */
export const CREATION_MARKER = /syncintent[a-f0-9]{32}/;
const CREATION_MARKER_GLOBAL = new RegExp(CREATION_MARKER.source, 'g');

/**
 * Removes creation markers from an HTML or plain-text description: block elements whose only content
 * is a marker go entirely, as do plain-text lines holding only a marker; stray tokens are then dropped.
 */
export function stripCreationMarkersHtml(html: string): string {
  if (!CREATION_MARKER.test(html)) return html;
  const marker = CREATION_MARKER.source;
  return html
    .replace(new RegExp(`<(p|div)\\b[^>]*>(?:\\s|&nbsp;|<br\\s*/?>)*${marker}(?:\\s|&nbsp;|<br\\s*/?>)*</\\1>`, 'gi'), '')
    .replace(new RegExp(`(?:^|\\n)(?:[ \\t]*\\n)*[ \\t]*${marker}[ \\t]*(?=\\n|$)`, 'g'), '')
    .replace(new RegExp(`[ \\t]*${marker}`, 'g'), '');
}

/**
 * Returns a copy of an ADF document without creation markers. Text nodes left empty and paragraphs
 * emptied by the removal are dropped; all other content and formatting stays untouched.
 */
export function stripCreationMarkersAdf(doc: any): any {
  const strip = (node: any): any | undefined => {
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'text') {
      if (typeof node.text !== 'string' || !CREATION_MARKER.test(node.text)) return node;
      const text = node.text.replace(CREATION_MARKER_GLOBAL, '');
      return text.trim() ? { ...node, text } : undefined;
    }
    if (!Array.isArray(node.content)) return node;
    const content = node.content.map(strip).filter((child: any) => child !== undefined);
    if (node.type === 'paragraph' && node.content.length > 0 && content.length === 0) return undefined;
    return { ...node, content };
  };
  return strip(doc) ?? { ...doc, content: [] };
}
