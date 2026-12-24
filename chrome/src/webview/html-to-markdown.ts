/**
 * HTML to Markdown Converter Content Script
 *
 * This script is injected into HTML pages when the user triggers
 * "View as Markdown" via the context menu. It extracts the readable
 * article content using Readability, converts it to Markdown using
 * Turndown, and stores the result on window so the viewer can consume it.
 *
 * Extraction notes:
 * - Readability strips the document title from the article body and replaces
 *   in-content <h1> with <h2>, so we pick a clean title and prepend it as the
 *   Markdown H1 ourselves.
 * - Heading wrapper divs that only carry the heading plus permalink/edit
 *   controls are unwrapped before Readability runs, otherwise Readability's
 *   conditional cleanup can drop short headings (e.g. Wikipedia sections).
 * - `keepClasses: true` keeps code language classes and Shiki `.line` spans
 *   available to the custom PRE rule.
 * - The custom PRE rule fences every <pre> (even without a child <code>),
 *   preserves the source verbatim and joins `.line` spans into lines.
 * - Tables without a heading row are converted to GFM tables instead of being
 *   kept as raw HTML; multi-line cells are flattened so tables stay valid and
 *   nested layout tables are flattened into sequential blocks.
 * - KaTeX / MathJax / MathML / Parsoid math is replaced by TeX placeholders
 *   before Readability runs and restored as `$...$` / `$$...$$` by Turndown.
 * - Lazy images (data-src / data-srcset / <picture>) are recovered, spacer
 *   images removed, and relative URLs resolved against the document base URI.
 * - Article-header class hints that Readability mistakes for site chrome are
 *   neutralized so the H1, hero image and intro survive extraction.
 * - Readability is also attempted when isProbablyReaderable() is false; its
 *   output is kept when it retained substantial text, otherwise the container
 *   fallback is used.
 */

import { isProbablyReaderable, Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
// @ts-ignore – no bundled typings for turndown-plugin-gfm
import { gfm } from 'turndown-plugin-gfm';

type ParsedArticle = NonNullable<ReturnType<Readability<string>['parse']>>;

/** Readability result below this text length is not trusted on non-readerable pages. */
const MIN_READERABLE_FALLBACK_TEXT_LENGTH = 400;

const FALLBACK_CONTENT_SELECTORS = [
  '#mw-content-text',
  '.mw-parser-output',
  'main',
  '[role="main"]',
  'article',
  '#main-content',
  '#bodyContent',
  '#main',
  '#content',
  '.content',
  '#primary',
];

function normalizeWhitespace(value: string | null | undefined): string {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function normalizeHeadingText(value: string | null | undefined): string {
  return normalizeWhitespace(value)
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[¶#]\s*$/g, '')
    .trim();
}

function titleStartsWith(full: string, prefix: string): boolean {
  const fullLower = full.toLowerCase();
  const prefixLower = prefix.toLowerCase();
  if (!prefixLower || !fullLower.startsWith(prefixLower)) return false;
  if (fullLower.length === prefixLower.length) return true;
  return /[\s|\-–—·•»:()\[\],;]/.test(fullLower[prefixLower.length]);
}

/** Strip a trailing " - Site Name" / " | Site Name" style suffix from a page title. */
function stripSiteSuffix(
  title: string,
  h1Texts: string[],
  siteName: string,
): string {
  const normalized = normalizeHeadingText(title);
  const separatorPattern = /\s+[|\-–—·•»]\s+/g;
  let lastMatch: RegExpExecArray | null = null;
  let match: RegExpExecArray | null;
  while ((match = separatorPattern.exec(normalized)) !== null) {
    lastMatch = match;
  }
  if (!lastMatch) return normalized;
  const prefix = normalized.slice(0, lastMatch.index).trim();
  const suffix = normalized.slice(lastMatch.index + lastMatch[0].length).trim();
  if (prefix.length < 2 || suffix.length === 0 || suffix.length > 40) {
    return normalized;
  }
  // Avoid losing real subtitles like "Foo - A Guide": only strip when the
  // prefix looks like a title (2+ words/CJK chars), matches the page H1, or
  // the suffix matches the declared site name.
  const prefixTokens = prefix.match(/[\u4e00-\u9fff]|[A-Za-z0-9_]+/g) || [];
  const normalizedSuffix = normalizeHeadingText(suffix).toLowerCase();
  const matchingH1 = normalizedSuffix
    ? h1Texts.find((h1) => h1.toLowerCase() === normalizedSuffix)
    : undefined;
  if (matchingH1) {
    // e.g. "TypeScript: Documentation - Everyday Types" with H1 "Everyday Types"
    return matchingH1;
  }
  const h1MatchesPrefix = h1Texts.some((h1) => h1.toLowerCase() === prefix.toLowerCase());
  const siteMatchesSuffix = Boolean(
    siteName &&
    (suffix.toLowerCase().includes(siteName.toLowerCase()) ||
      siteName.toLowerCase().includes(suffix.toLowerCase())),
  );
  if (prefixTokens.length >= 2 || h1MatchesPrefix || siteMatchesSuffix) {
    return prefix;
  }
  return normalized;
}

function getMetaContent(doc: Document, names: string[]): string {
  for (const name of names) {
    const el = doc.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
    const content = el?.getAttribute('content');
    if (content && content.trim()) return normalizeWhitespace(content);
  }
  return '';
}

function collectH1Texts(doc: Document): string[] {
  const texts: string[] = [];
  for (const h1 of Array.from(doc.querySelectorAll('h1'))) {
    const style = (h1 as HTMLElement).style;
    if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
    const text = normalizeHeadingText(h1.textContent);
    if (!text) continue;
    const className = `${h1.getAttribute('class') || ''} ${h1.getAttribute('id') || ''}`;
    if (/menu-title|sidebar|brand|logo|site-title|book-title/i.test(className)) continue;
    const chrome = h1.closest('header, nav, footer, aside');
    if (
      chrome &&
      !chrome.closest(
        'main, article, [role="main"], [role="article"], #mw-content-text, .mw-parser-output, #bodyContent, #primary, #main-content, #main, #handbook-content',
      )
    ) {
      continue;
    }
    texts.push(text);
  }
  return texts;
}

function pickTitle(doc: Document, article: ParsedArticle | null): string {
  const documentTitle = normalizeHeadingText(doc.title);
  const siteName = normalizeHeadingText(getMetaContent(doc, ['og:site_name']));
  const socialTitle = normalizeHeadingText(getMetaContent(doc, ['og:title', 'twitter:title']));
  const h1Texts = collectH1Texts(doc);

  let title = stripSiteSuffix(documentTitle, h1Texts, siteName);
  if (!title) {
    title = normalizeHeadingText(article?.title || '') || socialTitle;
  }

  // Sites such as Letterboxd/Goodreads/Good Food append author, episode or
  // site descriptors to <title>; when og:title is a clean prefix of it, use
  // that as the canonical title instead of trying to guess every separator.
  let usingSocial = false;
  if (
    socialTitle &&
    socialTitle.toLowerCase() !== siteName.toLowerCase() &&
    socialTitle.toLowerCase() !== documentTitle.toLowerCase()
  ) {
    const cleanSocial = stripSiteSuffix(socialTitle, h1Texts, siteName);
    if (cleanSocial && documentTitle && titleStartsWith(documentTitle, socialTitle)) {
      title = cleanSocial;
      usingSocial = true;
    }
  }

  if (
    title &&
    siteName &&
    title.toLowerCase() === siteName.toLowerCase() &&
    socialTitle &&
    socialTitle.toLowerCase() !== siteName.toLowerCase()
  ) {
    title = socialTitle;
  }
  if (title && h1Texts.length > 0) {
    const titleLower = title.toLowerCase();
    const sortedH1 = h1Texts.slice().sort((a, b) => b.length - a.length);
    for (const h1 of sortedH1) {
      const h1Lower = h1.toLowerCase();
      if (titleLower === h1Lower) {
        title = h1;
        break;
      }
      // H1s are the canonical article heading, but keep a richer social title
      // (e.g. "Film (1994)" where the H1 omits the year).
      if (!usingSocial && titleStartsWith(title, h1)) {
        title = h1;
        break;
      }
    }
  }
  if (!title) {
    title = documentTitle || socialTitle || h1Texts[0] || '';
  }
  return normalizeHeadingText(title);
}

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i;
const LAZY_SOURCE_ATTRS = [
  'data-src',
  'data-original',
  'data-lazy-src',
  'data-actualsrc',
  'data-url',
  'data-echo',
  'data-hi-res-src',
  'data-full-src',
  'data-original-src',
];

function resolveUrl(value: string, baseUrl: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('#') || URL_SCHEME_PATTERN.test(trimmed)) {
    return value;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return value;
  }
}

function resolveSrcset(value: string, baseUrl: string): string {
  if (/^\s*data:/i.test(value)) return value;
  return value
    .split(',')
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return '';
      const match = trimmed.match(/^(\S+)(\s+.*)?$/);
      if (!match) return trimmed;
      return resolveUrl(match[1], baseUrl) + (match[2] || '');
    })
    .filter(Boolean)
    .join(', ');
}

function pickSrcsetUrl(srcset: string, baseUrl: string): string {
  let bestUrl = '';
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const pieces = trimmed.split(/\s+/);
    const urlPart = pieces[0];
    if (!urlPart) continue;
    const descriptor = pieces.slice(1).join(' ');
    let score = 1;
    const widthMatch = descriptor.match(/^(\d+(?:\.\d+)?)w$/i);
    const densityMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
    if (widthMatch) score = Number(widthMatch[1]);
    else if (densityMatch) score = Number(densityMatch[1]) * 1000;
    if (score > bestScore) {
      bestScore = score;
      bestUrl = urlPart;
    }
  }
  return bestUrl ? resolveUrl(bestUrl, baseUrl) : '';
}

function isPlaceholderImageSrc(src: string): boolean {
  if (!src) return true;
  if (src.startsWith('data:')) return true;
  return /(?:^|\/)(?:s|spacer|blank|pixel|clear|transparent|loading|lazy|placeholder|1x1|empty)(?:[^/]*)?\.(?:gif|png|svg|jpe?g|webp)(?:[?#]|$)/i.test(src);
}

function isSpacerImage(img: Element, src: string): boolean {
  const widthAttr = img.getAttribute('width');
  const heightAttr = img.getAttribute('height');
  const width = widthAttr !== null ? Number.parseFloat(widthAttr) : Number.NaN;
  const height = heightAttr !== null ? Number.parseFloat(heightAttr) : Number.NaN;
  if ((Number.isFinite(width) && width <= 2) || (Number.isFinite(height) && height <= 2)) {
    return true;
  }
  const alt = normalizeWhitespace(img.getAttribute('alt'));
  return !alt && /(?:^|\/)(?:s|spacer|blank|pixel|clear|transparent|1x1)\.(?:gif|png)(?:[?#]|$)/i.test(src);
}

function prepareImagesAndUrls(doc: Document, baseUrl: string): void {
  for (const img of Array.from(doc.querySelectorAll('img'))) {
    if (!img.isConnected) continue;
    const currentSrc = img.getAttribute('src') || '';
    let src = currentSrc;
    if (isPlaceholderImageSrc(currentSrc)) {
      let replacement = '';
      for (const attr of LAZY_SOURCE_ATTRS) {
        const value = img.getAttribute(attr);
        if (value && value.trim()) {
          replacement = pickSrcsetUrl(value, baseUrl) || resolveUrl(value, baseUrl);
          if (replacement) break;
        }
      }
      if (!replacement) {
        const lazySrcset = img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset');
        if (lazySrcset) replacement = pickSrcsetUrl(lazySrcset, baseUrl);
      }
      if (!replacement) {
        const srcset = img.getAttribute('srcset');
        if (srcset) replacement = pickSrcsetUrl(srcset, baseUrl);
      }
      if (!replacement) {
        const picture = img.closest('picture');
        if (picture) {
          for (const source of Array.from(picture.querySelectorAll('source'))) {
            const sourceSrcset = source.getAttribute('srcset') || source.getAttribute('data-srcset');
            if (!sourceSrcset) continue;
            replacement = pickSrcsetUrl(sourceSrcset, baseUrl);
            if (replacement) break;
          }
        }
      }
      if (replacement) {
        src = replacement;
        img.setAttribute('src', src);
      }
    } else {
      src = resolveUrl(currentSrc, baseUrl);
      if (src !== currentSrc) img.setAttribute('src', src);
    }

    const srcset = img.getAttribute('srcset');
    if (srcset) img.setAttribute('srcset', resolveSrcset(srcset, baseUrl));

    if (isSpacerImage(img, src)) img.remove();
  }

  for (const source of Array.from(doc.querySelectorAll('source'))) {
    if (!source.isConnected) continue;
    for (const attr of ['srcset', 'data-srcset', 'src']) {
      const value = source.getAttribute(attr);
      if (!value) continue;
      source.setAttribute(
        attr,
        attr === 'srcset' || attr === 'data-srcset' ? resolveSrcset(value, baseUrl) : resolveUrl(value, baseUrl),
      );
    }
  }
  for (const media of Array.from(doc.querySelectorAll('video, audio, track, embed'))) {
    if (!media.isConnected) continue;
    for (const attr of ['src', 'poster']) {
      const value = media.getAttribute(attr);
      if (value) media.setAttribute(attr, resolveUrl(value, baseUrl));
    }
  }
  for (const anchor of Array.from(doc.querySelectorAll('a[href]'))) {
    if (!anchor.isConnected) continue;
    const href = anchor.getAttribute('href') || '';
    const resolved = resolveUrl(href, baseUrl);
    if (resolved !== href) anchor.setAttribute('href', resolved);
  }
}

function createMathPlaceholder(doc: Document, tex: string, display: boolean): Element {
  const span = doc.createElement('span');
  span.setAttribute('data-mv-math', tex);
  if (display) span.setAttribute('data-mv-math-display', '1');
  span.textContent = 'MATH';
  return span;
}

function extractMath(doc: Document): void {
  for (const katex of Array.from(doc.querySelectorAll('.katex'))) {
    if (!katex.isConnected) continue;
    const annotation = katex.querySelector('annotation[encoding="application/x-tex"]');
    const tex = normalizeWhitespace(annotation?.textContent || '');
    if (!tex) continue;
    const displayWrapper = katex.closest('.katex-display');
    const target = displayWrapper || katex;
    target.replaceWith(createMathPlaceholder(doc, tex, Boolean(displayWrapper)));
  }

  for (const script of Array.from(doc.querySelectorAll('script[type^="math/tex"]'))) {
    if (!script.isConnected) continue;
    const tex = normalizeWhitespace(script.textContent || '');
    if (!tex) continue;
    const display = (script.getAttribute('type') || '').includes('mode=display');
    const parent = script.parentElement;
    const parentClassName = parent?.getAttribute('class') || '';
    const parentLooksLikeMath = /(?:^|\s)MathJax(?:_Display)?(?:\s|$)/i.test(parentClassName);
    const target = parentLooksLikeMath && parent ? parent : script;
    target.replaceWith(createMathPlaceholder(doc, tex, display));
  }

  for (const math of Array.from(doc.querySelectorAll('math'))) {
    if (!math.isConnected) continue;
    if (math.closest('.katex')) continue;
    let tex = normalizeWhitespace(
      math.querySelector('annotation[encoding="application/x-tex"]')?.textContent || '',
    );
    const dataMw = math.getAttribute('data-mw');
    if (!tex && dataMw) {
      try {
        const parsed = JSON.parse(dataMw) as { body?: { extsrc?: unknown } };
        const extsrc = parsed?.body?.extsrc;
        if (typeof extsrc === 'string') tex = normalizeWhitespace(extsrc);
      } catch {
        // Ignore malformed Parsoid metadata
      }
    }
    if (!tex) continue;
    const className = math.getAttribute('class') || '';
    let display =
      math.getAttribute('display') === 'block' ||
      /(?:^|\s)mwe-math-element-block(?:\s|$)/.test(className) ||
      Boolean(dataMw && /"display"\s*:\s*"block"/.test(dataMw));
    let target: Element = math;
    const mweWrapper = math.closest('.mwe-math-element');
    if (mweWrapper && mweWrapper !== math) {
      target = mweWrapper;
      if (/(?:^|\s)mwe-math-element-block(?:\s|$)/.test(mweWrapper.getAttribute('class') || '')) {
        display = true;
      }
    }
    target.replaceWith(createMathPlaceholder(doc, tex, display));
  }
}

/** Block-level tags hoisted out of flattened table cells. */
const BLOCK_TAGS = new Set([
  'TABLE', 'DIV', 'P', 'UL', 'OL', 'DL', 'PRE', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'FIGURE', 'FIGCAPTION',
]);

/** Flatten layout tables that wrap nested content tables into sequential blocks. */
function flattenNestedTables(doc: Document): void {
  for (const table of Array.from(doc.querySelectorAll('table'))) {
    if (!table.isConnected || !table.querySelector('table')) continue;
    const container = doc.createElement('div');
    const caption = Array.from(table.children).find((child) => child.nodeName === 'CAPTION');
    if (caption) {
      const captionText = normalizeWhitespace(caption.textContent);
      if (captionText) {
        const p = doc.createElement('p');
        p.textContent = captionText;
        container.appendChild(p);
      }
    }
    const rows = Array.from(table.querySelectorAll('tr')).filter(
      (row) => row.closest('table') === table,
    );
    for (const row of rows) {
      for (const cell of Array.from(row.children)) {
        if (cell.nodeName !== 'TD' && cell.nodeName !== 'TH') continue;
        let paragraph: HTMLElement | null = null;
        for (const child of Array.from(cell.childNodes)) {
          if (child.nodeType === 1) {
            const el = child as Element;
            if (BLOCK_TAGS.has(el.nodeName) || /^H[1-6]$/.test(el.nodeName)) {
              container.appendChild(child);
              paragraph = null;
              continue;
            }
          } else if (child.nodeType === 3) {
            if (!normalizeWhitespace(child.textContent)) {
              if (paragraph) paragraph.appendChild(child);
              continue;
            }
          } else {
            continue;
          }
          if (!paragraph) {
            paragraph = doc.createElement('p');
            container.appendChild(paragraph);
          }
          paragraph.appendChild(child);
        }
      }
    }
    table.replaceWith(container);
  }
}

const READABILITY_UNLIKELY_HINT =
  /-ad-|ai2html|banner|breadcrumbs|combx|comment|community|cover-wrap|disqus|extra|footer|gdpr|header|legends|menu|related|remark|replies|rss|shoutbox|sidebar|skyscraper|social|sponsor|supplemental|ad-break|agegate|pagination|pager|popup|yom-remote/i;
const CHROME_LIKE_HINT =
  /site-header|site-footer|navbar|navigation|\bmenu\b|sidebar|breadcrumb|share|social|comment|related|widget|promo|advert/i;

/**
 * Readability's unlikely-candidate regex matches class/id tokens such as
 * "header", "media" or "banner" — common on real article headers
 * (`.post-header`, `.entry-header`) — and prunes the H1, hero image and intro
 * along with them. Neutralize only those hints on the heading ancestry and
 * its header subtree, leaving site navigation/chrome untouched.
 */
function protectArticleHeader(doc: Document): void {
  const clearHints = (el: Element): boolean => {
    const hint = `${el.getAttribute('class') || ''} ${el.getAttribute('id') || ''}`.trim();
    if (!hint || !READABILITY_UNLIKELY_HINT.test(hint) || CHROME_LIKE_HINT.test(hint)) {
      return false;
    }
    el.removeAttribute('class');
    el.removeAttribute('id');
    return true;
  };

  for (const h1 of Array.from(doc.querySelectorAll('h1'))) {
    if (!h1.isConnected) continue;
    const text = normalizeHeadingText(h1.textContent);
    if (!text) continue;
    const h1Hint = `${h1.getAttribute('class') || ''} ${h1.getAttribute('id') || ''}`;
    if (/logo|brand|site-title/i.test(h1Hint)) continue;
    if (h1.closest('nav, aside, footer')) continue;
    const mainRoot = h1.closest('main, article, [role="main"], [role="article"]');
    if (!mainRoot) continue;

    let ancestor: Element | null = h1.parentElement;
    while (ancestor && ancestor !== mainRoot) {
      if (clearHints(ancestor)) {
        for (const child of Array.from(ancestor.querySelectorAll('[class], [id]'))) {
          clearHints(child);
        }
      }
      ancestor = ancestor.parentElement;
    }
  }
}

/**
 * Prepare a cloned document for Readability:
 * - extract TeX from KaTeX / MathJax / MathML / Parsoid wiki math elements;
 * - resolve relative URLs and recover lazy-loaded images / srcset sources,
 *   and drop spacer/tracking pixel images;
 * - normalize code blocks and flatten nested layout tables;
 * - remove decorative heading controls (edit/permalink links) and unwrap
 *   heading self-links so headings read cleanly in Markdown;
 * - unwrap wrapper divs that only hold a single heading plus such controls;
 * - drop empty in-page anchors (permalink targets) outside headings;
 * - protect article headers from Readability's unlikely-candidate pruning.
 */
function preprocessClone(doc: Document, baseUrl: string): void {
  extractMath(doc);
  prepareImagesAndUrls(doc, baseUrl);
  normalizeCodeBlocks(doc);
  flattenNestedTables(doc);

  for (const heading of Array.from(doc.querySelectorAll('h1,h2,h3,h4,h5,h6'))) {
    if (!heading.isConnected) continue;
    const headingText = normalizeHeadingText(heading.textContent);

    for (const anchor of Array.from(heading.querySelectorAll('a'))) {
      if (!anchor.isConnected) continue;
      const href = anchor.getAttribute('href') || '';
      const className = `${anchor.getAttribute('class') || ''} ${anchor.getAttribute('id') || ''}`;
      const text = normalizeWhitespace(anchor.textContent);
      const decorative = /^(?:¶|#|§|\[?edit(?: source)?\]?)$/i.test(text);
      const anchorLike = /headerlink|heading-anchor|hash-link|anchor-link|permalink|mw-editsection|anchor/i.test(className);

      if (!text || decorative) {
        anchor.remove();
      } else if (
        anchorLike ||
        (href.startsWith('#') &&
          (text.toLowerCase() === headingText.toLowerCase() ||
            text.replace(/[¶#\s]/g, '') === headingText.replace(/[¶#\s]/g, '')))
      ) {
        while (anchor.firstChild) {
          anchor.parentNode?.insertBefore(anchor.firstChild, anchor);
        }
        anchor.remove();
      }
    }

    const parent = heading.parentElement;
    if (parent && parent.tagName === 'DIV') {
      const headingsInParent = parent.querySelectorAll('h1,h2,h3,h4,h5,h6');
      if (headingsInParent.length === 1) {
        for (const child of Array.from(parent.children)) {
          if (child === heading || child.contains(heading) || heading.contains(child)) continue;
          const className = `${child.getAttribute('class') || ''} ${child.getAttribute('id') || ''}`;
          const text = normalizeWhitespace(child.textContent);
          const isControl =
            /editsection|mw-editsection|edit-section|heading-action|heading-anchor|headerlink|anchor/i.test(className) ||
            text === '' ||
            /^\[?(?:edit|edit source)\]?$/i.test(text);
          if (
            isControl &&
            (child.tagName === 'A' || child.tagName === 'SPAN' || child.tagName === 'BUTTON' || text === '')
          ) {
            child.remove();
          }
        }
        const parentText = normalizeWhitespace(parent.textContent);
        const currentHeadingText = normalizeWhitespace(heading.textContent);
        if (parentText === currentHeadingText && parent.parentNode) {
          parent.parentNode.insertBefore(heading, parent);
          parent.remove();
        }
      }
    }
  }

  for (const anchor of Array.from(doc.querySelectorAll('a'))) {
    if (!anchor.isConnected) continue;
    const href = anchor.getAttribute('href') || '';
    const text = normalizeWhitespace(anchor.textContent);
    const className = anchor.getAttribute('class') || '';
    if (
      !text &&
      !anchor.querySelector('img, picture, video, iframe') &&
      (href.startsWith('#') || /anchor|permalink/i.test(className))
    ) {
      anchor.remove();
    }
  }

  protectArticleHeader(doc);
}

const IGNORED_CODE_LANGUAGES = new Set([
  'none',
  'default',
  'notranslate',
  'table',
  'text',
  'plain',
  'plaintext',
  'nohighlight',
  'terminal',
  'copy',
]);

const CODE_LANGUAGE_ALIASES: Record<string, string> = {
  python3: 'python',
  javascript: 'js',
  typescript: 'ts',
  pycon: 'python',
};

function normalizeCodeLanguage(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/^language-/, '').replace(/^lang-/, '');
  if (IGNORED_CODE_LANGUAGES.has(value)) return '';
  return CODE_LANGUAGE_ALIASES[value] || value;
}

function detectCodeLanguage(pre: Element, code: Element | null): string {
  const annotated = pre.getAttribute('data-mv-lang') || code?.getAttribute('data-mv-lang') || '';
  if (annotated) {
    const normalized = normalizeCodeLanguage(annotated);
    if (normalized) return normalized;
  }
  for (const el of [code, pre]) {
    if (!el) continue;
    for (const attr of ['data-lang', 'data-language', 'lang']) {
      const value = el.getAttribute(attr);
      if (value && value.trim()) {
        const normalized = normalizeCodeLanguage(value);
        if (normalized) return normalized;
      }
    }
    const className = el.getAttribute('class') || '';
    const brushMatch = className.match(/brush:\s*([a-z0-9_+#.-]+)/i);
    if (brushMatch) {
      const normalized = normalizeCodeLanguage(brushMatch[1]);
      if (normalized) return normalized;
    }
    const match = className.match(/(?:language|lang)-([a-z0-9_+#.-]+)/i);
    if (match) {
      const normalized = normalizeCodeLanguage(match[1]);
      if (normalized) return normalized;
    }
  }

  const languageLabel = pre.querySelector('.language-id, [class*="language-id"]');
  if (languageLabel) {
    const normalized = normalizeCodeLanguage(normalizeWhitespace(languageLabel.textContent));
    if (normalized) return normalized;
  }

  const sparkMatch = (pre.getAttribute('class') || '').match(
    /(?:^|\s)sp-(javascript|typescript|jsx|tsx|json|html|css|python|bash|shell|java|c\+\+|csharp|go|rust|ruby|php|sql|yaml|markdown)(?:\s|$)/i,
  );
  if (sparkMatch) {
    const normalized = normalizeCodeLanguage(sparkMatch[1]);
    if (normalized) return normalized;
  }

  let ancestor: Element | null = pre.parentElement;
  for (let depth = 0; ancestor && depth < 3; depth++, ancestor = ancestor.parentElement) {
    const className = ancestor.getAttribute('class') || '';
    const match = className.match(
      /(?:highlight-(?:source|text)-|language-|mw-highlight-lang-)([a-z0-9_+#.-]+)/i,
    );
    if (match) {
      const normalized = normalizeCodeLanguage(match[1]);
      if (normalized) return normalized;
    }
    const highlightMatch = className.match(/(?:^|\s)highlight-([a-z0-9_+#.-]+)/i);
    if (highlightMatch) {
      const normalized = normalizeCodeLanguage(highlightMatch[1]);
      if (normalized) return normalized;
    }
  }

  let sibling: Element | null = pre.previousElementSibling;
  for (let depth = 0; sibling && depth < 2; depth++, sibling = sibling.previousElementSibling) {
    const className = sibling.getAttribute('class') || '';
    if (/(?:^|\s)lang(?:uage)?(?:-label)?(?:\s|$)/i.test(className)) {
      const text = normalizeWhitespace(sibling.textContent);
      if (text && text.length <= 16) {
        const normalized = normalizeCodeLanguage(text);
        if (normalized) return normalized;
      }
    }
  }
  return '';
}

function extractPreText(pre: Element): string {
  const codeEl = pre.querySelector('code');
  const preText = normalizeWhitespace(pre.textContent);
  const codeText = codeEl ? normalizeWhitespace(codeEl.textContent) : '';
  const root = codeEl && codeText && preText && codeText.length >= preText.length * 0.8 ? codeEl : pre;
  const clone = root.cloneNode(true) as Element;
  clone
    .querySelectorAll(
      '[class*="lineno"], [class*="line-number"], .linenos, .gutter, .line-numbers-rows, [aria-hidden="true"], .language-id, [class*="language-id"], a.playground-link, .playground-link, .error-behind',
    )
    .forEach((el) => el.remove());

  const allLineElements = Array.from(clone.querySelectorAll('.line, .cm-line'));
  const lineElements = allLineElements.filter(
    (el) => !allLineElements.some((other) => other !== el && el.contains(other)),
  );
  if (lineElements.length >= 2) {
    const lines = lineElements
      .map((line) => {
        const lineClone = line.cloneNode(true) as Element;
        lineClone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
        return (lineClone.textContent || '').replace(/\n+$/, '');
      })
      .join('\n');

    // Syntax highlighter decorations such as Twoslash compiler errors sit
    // alongside the .line wrappers; keep their text instead of dropping it.
    const extras: string[] = [];
    const collectExtras = (container: Element): void => {
      for (const child of Array.from(container.children)) {
        if (lineElements.some((line) => line === child || line.contains(child))) continue;
        if (lineElements.some((line) => child.contains(line))) {
          collectExtras(child);
          continue;
        }
        const childElements = Array.from(child.children);
        const text = normalizeWhitespace(
          childElements.length > 0
            ? childElements.map((item) => item.textContent || '').join(' ')
            : child.textContent || '',
        );
        if (text) extras.push(text);
      }
    };
    collectExtras(clone);
    return [lines, ...extras].join('\n').replace(/\r\n/g, '\n').replace(/\n$/, '');
  }

  clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
  let text = clone.textContent || '';
  if (!text.includes('\n')) {
    const blocks = Array.from(clone.children).filter(
      (child) =>
        (child.nodeName === 'DIV' || child.nodeName === 'P') && normalizeWhitespace(child.textContent),
    );
    if (blocks.length >= 2) {
      text = blocks.map((block) => block.textContent || '').join('\n');
    }
  }
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '');
}

function normalizeCodeBlocks(doc: Document): void {
  for (const pre of Array.from(doc.querySelectorAll('pre'))) {
    if (!pre.isConnected) continue;
    const code = pre.querySelector('code');
    const language = detectCodeLanguage(pre, code);
    if (language) pre.setAttribute('data-mv-lang', language);
    if (pre.children.length === 0) continue;
    const text = extractPreText(pre);
    if (text) {
      // Replace line spans / language labels / Try buttons with plain text so
      // Readability's serialization keeps the exact code content and newlines.
      pre.textContent = text;
    }
  }
}

/** GFM tables require a heading row; mirrors turndown-plugin-gfm's check. */
function isHeadingRow(row: Element | null | undefined): boolean {
  if (!row) return false;
  const parent = row.parentNode as Element | null;
  if (!parent) return false;
  if (parent.nodeName === 'THEAD') return true;

  let firstNode: Node | null = parent.firstChild;
  while (firstNode && firstNode.nodeType === 3 && !/\S/.test((firstNode as Text).data)) {
    firstNode = firstNode.nextSibling;
  }
  if (firstNode !== row) return false;
  if (!(parent.nodeName === 'TABLE' || parent.nodeName === 'TBODY')) return false;

  if (parent.nodeName === 'TBODY') {
    const previous = parent.previousElementSibling;
    if (previous && !(previous.nodeName === 'THEAD' && !(previous.textContent || '').trim())) {
      return false;
    }
  }

  const cells = Array.from(row.children);
  return cells.length > 0 && cells.every((cell) => cell.nodeName === 'TH');
}

function tableToMarkdown(table: Element, convertedContent: string): string {
  const captionEl = table.querySelector(':scope > caption');
  const caption = captionEl ? normalizeWhitespace(captionEl.textContent) : '';
  const captionPrefix = caption ? `**${caption}**\n\n` : '';
  const captionOnly = captionPrefix ? '\n\n' + captionPrefix : '';
  const body = (convertedContent || '').trim();
  if (!body) return captionOnly;
  const lines = body
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return captionOnly;
  const rows = lines.map((line) =>
    line.replace(/^\|\s?/, '').replace(/\s?\|$/, '').split(/\s\|\s/),
  );
  if (rows.length === 1) {
    const cells = rows[0].map((cell) => cell.trim()).filter(Boolean);
    if (cells.length === 0) return captionOnly;
    return '\n\n' + captionPrefix + cells.join('\n\n') + '\n\n';
  }
  const columnCount = Math.max(...rows.map((row) => row.length));
  const padRow = (cells: string[]): string => {
    const padded = cells.slice();
    while (padded.length < columnCount) padded.push('');
    return '| ' + padded.map((cell) => cell.replace(/\|/g, '\\|').trim()).join(' | ') + ' |';
  };
  const output: string[] = [];
  output.push(padRow(rows[0]));
  output.push('| ' + Array.from({ length: columnCount }, () => '---').join(' | ') + ' |');
  for (let i = 1; i < rows.length; i++) {
    output.push(padRow(rows[i]));
  }
  return '\n\n' + captionPrefix + output.join('\n') + '\n\n';
}

function buildTurndownService(): TurndownService {
  const td = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });
  td.use(gfm);

  // Remove elements Turndown should silently ignore
  td.remove([
    'script',
    'style',
    'noscript',
    'svg' as any,
    'iframe',
    'canvas',
    'form',
    'button',
    'dialog',
  ]);

  // Skip base64 images – they bloat the markdown and are useless as text
  td.addRule('ignoreBase64Images', {
    filter(node: Node): boolean {
      if ((node as Element).nodeName === 'IMG') {
        const src = (node as Element).getAttribute('src') || '';
        return src.startsWith('data:image');
      }
      return false;
    },
    replacement(): string {
      return '';
    },
  });

  // TeX placeholders injected during preprocessing (KaTeX, MathJax, MathML,
  // Parsoid wiki math); keep the TeX verbatim instead of escaping it.
  td.addRule('mathPlaceholder', {
    filter(node: Node): boolean {
      const el = node as Element;
      return el.nodeName === 'SPAN' && el.hasAttribute('data-mv-math');
    },
    replacement(content: string, node: Node): string {
      const el = node as Element;
      const tex = el.getAttribute('data-mv-math') || '';
      if (!tex) return '';
      if (el.getAttribute('data-mv-math-display') === '1') {
        return '\n\n$$' + tex + '$$\n\n';
      }
      return '$' + tex + '$';
    },
  });

  // Drop empty / permalink heading links left behind by Readability
  td.addRule('emptyOrDecorativeLink', {
    filter(node: Node): boolean {
      const el = node as Element;
      if (el.nodeName !== 'A') return false;
      const text = normalizeWhitespace(el.textContent);
      if (!text) return true;
      const className = el.getAttribute('class') || '';
      const href = el.getAttribute('href') || '';
      return href.startsWith('#') && /anchor|headerlink|permalink|hash-link/i.test(className);
    },
    replacement(content: string): string {
      return content;
    },
  });

  // Fence every <pre>, even without a child <code>; keep text verbatim and
  // recover language / line structure from classes before Readability cleanup.
  td.addRule('preCodeBlock', {
    filter(node: Node): boolean {
      return (node as Element).nodeName === 'PRE';
    },
    replacement(content: string, node: Node): string {
      const pre = node as Element;
      const code = pre.querySelector('code');
      const text = extractPreText(pre);
      if (!text) return '';
      if (pre.closest('td, th')) {
        // Code inside a table cell must stay on a single line for GFM tables.
        const inline = normalizeWhitespace(text).replace(/`/g, '\\`');
        return inline ? '`' + inline + '`' : '';
      }
      const language = detectCodeLanguage(pre, code);
      let fenceSize = 3;
      const fenceRuns = text.match(/^`{3,}/gm);
      if (fenceRuns) {
        fenceSize = Math.max(...fenceRuns.map((run) => run.length)) + 1;
      }
      const fence = '`'.repeat(fenceSize);
      return '\n\n' + fence + language + '\n' + text + '\n' + fence + '\n\n';
    },
  });

  // Keep multi-line cell content from breaking GFM table rows.
  td.addRule('flatTableCell', {
    filter: ['th', 'td'],
    replacement(content: string, node: Node): string {
      const el = node as Element;
      const clean = normalizeWhitespace(content.replace(/\n+/g, ' '));
      const parent = el.parentNode as Element | null;
      const index = parent ? Array.from(parent.childNodes).indexOf(el) : 0;
      const prefix = index === 0 ? '| ' : ' ';
      return prefix + clean + ' |';
    },
  });

  // GFM plugin keeps tables without a heading row as raw HTML; convert those
  // (when they are not layout tables with nested tables) to GFM tables.
  td.addRule('looseTable', {
    filter(node: Node): boolean {
      if ((node as Element).nodeName !== 'TABLE') return false;
      const table = node as HTMLTableElement;
      if (table.querySelector('table')) return false;
      return !isHeadingRow(table.rows[0]);
    },
    replacement(content: string, node: Node): string {
      return tableToMarkdown(node as Element, content);
    },
  });

  // For loose tables the caption is re-emitted by tableToMarkdown(); suppress
  // the default text conversion so it does not become a duplicated header row.
  td.addRule('looseTableCaption', {
    filter(node: Node): boolean {
      const el = node as Element;
      if (el.nodeName !== 'CAPTION') return false;
      const table = el.parentElement;
      if (!table || table.nodeName !== 'TABLE') return false;
      if (table.querySelector('table')) return false;
      return !isHeadingRow((table as HTMLTableElement).rows[0]);
    },
    replacement(): string {
      return '';
    },
  });

  return td;
}

function cleanMarkdown(markdown: string): string {
  return markdown
    .replace(/^[ \t]*[-·][ \t]*$/gm, '')
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Whether a heading is the page title (optionally with a site suffix). */
function headingMatchesTitle(headingText: string, titleText: string): boolean {
  if (!headingText || !titleText) return false;
  if (headingText === titleText) return true;
  // Allow site-prefix decoration like "Title - Site", but not a longer heading
  // that merely starts with a short title (e.g. title "Array" vs "Array indices").
  return [' - ', ' — ', ' – ', ' | ', ': ', '· ', '• '].some(
    (separator) => headingText.startsWith(titleText + separator),
  );
}

/** Ensure the converted Markdown starts with the extracted page title as H1. */
function prependTitle(markdown: string, title: string): string {
  if (!markdown || !title) return markdown;
  const titleText = normalizeHeadingText(title).toLowerCase();
  const lines = markdown.split('\n');
  const headingTextAt = (line: string): string =>
    normalizeHeadingText(
      line
        .replace(/^#+\s*/, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\*\*/g, ''),
    ).toLowerCase();

  const firstIndex = lines.findIndex((line) => line.trim());
  if (firstIndex >= 0 && /^# +/.test(lines[firstIndex])) {
    if (headingMatchesTitle(headingTextAt(lines[firstIndex]), titleText)) return markdown;
    return `# ${title}\n\n${markdown}`;
  }

  for (let i = 0; i < Math.min(lines.length, 12); i++) {
    const match = lines[i].match(/^#{1,6} +(.*)$/);
    if (!match) continue;
    if (headingMatchesTitle(headingTextAt(lines[i]), titleText)) {
      lines[i] = '# ' + match[1].replace(/^#+\s*/, '');
      return lines.join('\n');
    }
  }
  return `# ${title}\n\n${markdown}`;
}

export interface HtmlConvertedMarkdown {
  markdown: string;
  title: string;
  /** Original page URL */
  url: string;
}

declare global {
  interface Window {
    __mvHtmlConvertedMarkdown?: HtmlConvertedMarkdown;
    __markdownViewerInjected?: boolean;
  }
}

function convertHtmlPageToMarkdown(): HtmlConvertedMarkdown | null {
  // Self-detect: only convert if the page is a rendered HTML document.
  // For raw files (text/plain, application/octet-stream, etc.) the viewer
  // can render them directly from document.body.textContent.
  const contentType: string =
    (document as unknown as { contentType?: string }).contentType || '';

  if (contentType && !contentType.includes('text/html')) {
    return null;
  }

  // If contentType is empty (e.g. some file:// URLs) check whether the body
  // is just a single <pre> wrapper – a clear sign this is raw plain text.
  if (!contentType) {
    const kids = Array.from(document.body?.children ?? []);
    if (kids.length === 1 && kids[0].tagName === 'PRE') {
      return null;
    }
  }

  // Clone to avoid mutating the live DOM
  const documentClone = document.cloneNode(true) as Document;

  // Try Readability even when isProbablyReaderable() rejects the page: it can
  // still extract clean content from some tables/short docs; preprocess the
  // clone first so headings survive Readability's conditional cleanup.
  const isReaderable = isProbablyReaderable(documentClone);
  const baseUrl = document.baseURI || window.location.href;
  preprocessClone(documentClone, baseUrl);

  let articleContent: string | null = null;
  let article: ParsedArticle | null = null;
  try {
    // Readability mutates its input document; keep the preprocessed clone
    // intact for the fallback path when Readability result is not trusted.
    const readabilityDocument = isReaderable
      ? documentClone
      : (documentClone.cloneNode(true) as Document);
    const reader = new Readability(readabilityDocument, { keepClasses: true });
    article = reader.parse();
  } catch (e) {
    console.warn('[mv:html2md] Readability failed:', e);
    // Readability failed; fall through to manual fallback
  }
  if (article && article.content) {
    const textLength = (article.textContent || '').trim().length;
    if (isReaderable || textLength >= MIN_READERABLE_FALLBACK_TEXT_LENGTH) {
      articleContent = article.content;
    }
  }

  // Fallback: pick the most content-rich container
  if (!articleContent) {
    const mainEl =
      FALLBACK_CONTENT_SELECTORS
        .map((selector) => documentClone.querySelector(selector))
        .find((element): element is Element => element !== null) || documentClone.body;
    articleContent = mainEl ? mainEl.innerHTML : '';
  }

  const title = pickTitle(document, article);
  const td = buildTurndownService();
  const markdown = prependTitle(cleanMarkdown(td.turndown(articleContent)), title);

  return {
    markdown,
    title,
    url: window.location.href,
  };
}

if (window.__markdownViewerInjected) {
  console.log('[html-to-markdown] Markdown Viewer already injected, skipping DOM convert.');
} else {
  // Run immediately when injected and expose the result on window.
  // Returns null for non-HTML pages so the viewer falls back to raw textContent.
  const result = convertHtmlPageToMarkdown();
  if (result) {
    window.__mvHtmlConvertedMarkdown = result;
  }
}
