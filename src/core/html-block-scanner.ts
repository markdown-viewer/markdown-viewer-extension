/**
 * Balanced HTML element scanner shared by the markdown block splitter and
 * remark-inline-html.
 *
 * CommonMark ends type-6 HTML blocks (`<div>`, `<section>`, `<table>`, …) at
 * the first blank line. For embedded HTML that is formatted with blank lines
 * for readability this cuts one element into several markdown blocks, and
 * remark then parses the middle as markdown. The splitter and the remark plugin
 * both need to know the line/offset where an explicitly closed root element
 * ends so the whole element can stay a single raw HTML block.
 *
 * The scanner is intentionally tolerant about tag nesting (optional end tags
 * such as `<p>`/`<li>` are closed by their ancestor's closing tag), skips
 * comments, declarations, CDATA and raw-text element bodies (`<script>`,
 * `<style>`, `<textarea>`, `<title>`), and returns null when the root element
 * is void/self-closing or never closes — callers then keep CommonMark's
 * blank-line behavior.
 */

const TAG_NAME_START = /[A-Za-z]/;
const TAG_NAME_CHAR = /[A-Za-z0-9:-]/;
const HTML_WHITESPACE = /[\t\n\f\r ]/;

/** HTML void elements never have a closing tag. */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame',
  'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track',
  'wbr',
]);

/** Elements whose content is raw text: tags inside them are not parsed. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title']);

interface OpeningTag {
  name: string;
  /** Offset just past the tag's `>`. */
  end: number;
  selfClosing: boolean;
}

function isTagNameStart(char: string | undefined): boolean {
  return char !== undefined && TAG_NAME_START.test(char);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readTagName(text: string, start: number): { name: string; end: number } | null {
  if (!isTagNameStart(text[start])) return null;
  let i = start + 1;
  while (i < text.length && TAG_NAME_CHAR.test(text[i])) i++;
  return { name: text.slice(start, i).toLowerCase(), end: i };
}

/**
 * Find the `>` that closes a tag starting at `from`, skipping quoted attribute
 * values (which may contain `>` and span lines). Returns -1 if it never closes.
 */
function findTagClose(text: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < text.length; i++) {
    const char = text[i];
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return i;
  }
  return -1;
}

/**
 * Read an opening tag beginning at `pos` (which must point at `<`).
 * Quoted attribute values may contain `>` and span lines.
 */
function readOpeningTag(text: string, pos: number): OpeningTag | null {
  const tagName = readTagName(text, pos + 1);
  if (!tagName) return null;

  const close = findTagClose(text, tagName.end);
  if (close === -1) return null;
  let slashIndex = close - 1;
  while (slashIndex > pos && HTML_WHITESPACE.test(text[slashIndex])) slashIndex--;
  return {
    name: tagName.name,
    end: close + 1,
    selfClosing: text[slashIndex] === '/',
  };
}

/** Read a closing tag beginning at `pos` (`</`). */
function readClosingTag(text: string, pos: number): { name: string; end: number } | null {
  let i = pos + 2;
  while (i < text.length && HTML_WHITESPACE.test(text[i])) i++;
  const tagName = readTagName(text, i);
  if (!tagName) return null;
  i = tagName.end;
  while (i < text.length && HTML_WHITESPACE.test(text[i])) i++;
  if (text[i] === '/') i++;
  if (text[i] !== '>') return null;
  return { name: tagName.name, end: i + 1 };
}

/** Find the end of a raw-text element, e.g. `</script>`. */
function findRawTextClose(text: string, from: number, tagName: string): number | null {
  const re = new RegExp(`</${escapeRegExp(tagName)}\\s*/?>`, 'ig');
  re.lastIndex = from;
  const match = re.exec(text);
  return match ? match.index + match[0].length : null;
}

/**
 * Scan a block-level HTML element starting at `startOffset`.
 *
 * Returns the offset just past the closing tag of the root element opened at
 * `startOffset`. Returns null when the offset does not start with a non-void,
 * non-self-closing opening tag or when the root element never closes.
 */
export function scanBalancedHtmlElement(
  text: string,
  startOffset: number,
): number | null {
  if (startOffset < 0 || startOffset >= text.length) return null;

  let pos = startOffset;
  while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\f')) {
    pos++;
  }
  if (text[pos] !== '<' || !isTagNameStart(text[pos + 1])) return null;

  const root = readOpeningTag(text, pos);
  if (!root || root.selfClosing || VOID_ELEMENTS.has(root.name)) return null;

  const stack: string[] = [root.name];
  let cursor = root.end;

  if (RAW_TEXT_ELEMENTS.has(root.name)) {
    return findRawTextClose(text, cursor, root.name);
  }

  while (cursor < text.length) {
    const lt = text.indexOf('<', cursor);
    if (lt === -1) return null;
    cursor = lt;

    if (text.startsWith('<!--', cursor)) {
      const end = text.indexOf('-->', cursor + 4);
      if (end === -1) return null;
      cursor = end + 3;
      continue;
    }

    if (text.slice(cursor, cursor + 9).toUpperCase() === '<![CDATA[') {
      const end = text.indexOf(']]>', cursor + 9);
      if (end === -1) return null;
      cursor = end + 3;
      continue;
    }

    const next = text[cursor + 1];
    if (next === '!' || next === '?') {
      // Declaration or processing instruction, e.g. <!DOCTYPE html> / <?xml ?>.
      const close = findTagClose(text, cursor + 2);
      if (close === -1) return null;
      cursor = close + 1;
      continue;
    }

    if (next === '/') {
      const closing = readClosingTag(text, cursor);
      if (!closing) {
        cursor++;
        continue;
      }
      cursor = closing.end;
      const matchIndex = stack.lastIndexOf(closing.name);
      if (matchIndex !== -1) {
        // Tolerate omitted end tags inside the root element: closing an
        // ancestor closes all unmatched descendants opened after it.
        stack.length = matchIndex;
        if (stack.length === 0) return cursor;
      }
      continue;
    }

    if (isTagNameStart(next)) {
      const opening = readOpeningTag(text, cursor);
      if (!opening) {
        cursor++;
        continue;
      }
      cursor = opening.end;
      if (opening.selfClosing || VOID_ELEMENTS.has(opening.name)) continue;
      stack.push(opening.name);
      if (RAW_TEXT_ELEMENTS.has(opening.name)) {
        const closeEnd = findRawTextClose(text, cursor, opening.name);
        if (closeEnd === null) return null;
        cursor = closeEnd;
        stack.pop();
      }
      continue;
    }

    cursor++;
  }

  return null;
}

/** Count `\n` characters in `text[from, to)`. */
export function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}
