/**
 * HTML → Markdown content-script contract tests.
 *
 * The "View as Markdown" content script (`chrome/src/webview/html-to-markdown.ts`)
 * is bundled on the fly and run in a real Chromium page, then the exposed
 * `window.__mvHtmlConvertedMarkdown` result is asserted. This locks in the
 * extraction fixes that are hard to validate from pure helpers:
 *  - clean title selection + prepended H1 (including docs suffix/H1 matching
 *    and ignoring site header H1s);
 *  - Shiki/Twoslash code block preservation, inline-<code> pre content,
 *    MediaWiki syntax-highlight languages;
 *  - KaTeX / MathJax / MathML / Parsoid math extraction to raw TeX;
 *  - lazy images, srcset/picture selection, spacer removal, URL resolution;
 *  - single-row layout tables, loose tables with captions, nested layout tables;
 *  - non-readerable fallback container selection;
 *  - non-technical site titles (social title prefixes, bidi marks, parenthetical
 *    site suffixes), article-header preservation, and poem line breaks.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { build } from 'esbuild';
import type { Browser } from 'playwright-core';
import { launchBrowser } from '../../../scripts/documd.js';

const PAGE_PATH = '/docs/guide.html';
const FILLER = 'Readable paragraph text for article extraction and conversion. '.repeat(10);

interface ConvertedMarkdown {
  markdown: string;
  title: string;
  url: string;
}

let browser: Browser;
let bundleScript = '';
let server: http.Server;
let origin = '';
let fixtureHtml = '';

function htmlPage(body: string, options: { title?: string; head?: string } = {}): string {
  return `<!doctype html><html><head><meta charset="utf-8">
    <title>${options.title || 'Test Page'}</title>${options.head || ''}
  </head><body>${body}</body></html>`;
}

function articleBody(content: string, h1 = 'Test Page'): string {
  return `<article><h1>${h1}</h1><p>${FILLER}</p>${content}</article>`;
}

async function convert(html: string): Promise<ConvertedMarkdown> {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    fixtureHtml = html;
    await page.goto(origin + PAGE_PATH, { waitUntil: 'domcontentloaded' });
    await page.addScriptTag({ content: bundleScript });
    const result = await page.evaluate(
      () =>
        (window as Window & { __mvHtmlConvertedMarkdown?: ConvertedMarkdown }).__mvHtmlConvertedMarkdown ??
        null,
    );
    assert.ok(errors.length === 0, `converter must not throw; collected: ${errors.join(' | ')}`);
    assert.ok(result, 'converter must expose window.__mvHtmlConvertedMarkdown');
    return result;
  } finally {
    await page.close();
  }
}

before(async () => {
  server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === PAGE_PATH) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(fixtureHtml);
      return;
    }
    // Fixture image requests are intentionally 404; tests only assert URLs.
    response.writeHead(404);
    response.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
  const bundled = await build({
    entryPoints: [path.resolve('chrome/src/webview/html-to-markdown.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome120'],
    write: false,
  });
  bundleScript = bundled.outputFiles[0].text;
  browser = await launchBrowser({});
});

after(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
});

describe('HTML to Markdown content script (browser)', () => {
  it('prepends the page title as H1 when Readability strips the article heading', async () => {
    const result = await convert(
      htmlPage(articleBody('<p>Second paragraph of the article.</p>', 'Deep Guide'), {
        title: 'Deep Guide',
      }),
    );
    assert.equal(result.title, 'Deep Guide');
    assert.ok(
      result.markdown.startsWith('# Deep Guide\n\n'),
      `expected a prepended H1, got:\n${result.markdown.slice(0, 160)}`,
    );
  });

  it('uses an exact H1 match for documentation titles with a site prefix/suffix', async () => {
    const result = await convert(
      htmlPage(
        `<div id="handbook-content" role="article">
          <h1>Everyday Types</h1>
          <article><p>${FILLER}</p><p>Types also appear in many other places.</p></article>
        </div>`,
        { title: 'TypeScript: Documentation - Everyday Types' },
      ),
    );
    assert.equal(result.title, 'Everyday Types');
    assert.ok(result.markdown.startsWith('# Everyday Types\n\n'));
  });

  it('ignores site header H1s when picking and prepending the page title', async () => {
    const result = await convert(
      htmlPage(
        `<div id="column1">
          <header class="header"><div><h1>Node.js v26.15.1 documentation</h1></div></header>
          <main>
            <p>${FILLER}</p>
            <h2>Reading files</h2>
            <p>Additional body text for the article.</p>
          </main>
        </div>`,
        { title: 'File system | Node.js v26.15.1 documentation' },
      ),
    );
    assert.equal(result.title, 'File system');
    assert.ok(result.markdown.startsWith('# File system\n\n'));
    assert.ok(!result.markdown.includes('# Node.js v26.15.1 documentation'));
  });

  it('preserves Shiki/Twoslash code lines, language label, and compiler error text', async () => {
    const codeHtml = `<pre class="shiki light-plus twoslash lsp"><div class="language-id">ts</div><div class="code-container" tabindex="0"><code><div class="line"><span>// Would be a runtime error if executed!</span></div><div class="line"><span>greet</span><span>(</span><span>42</span><span>);</span></div><span class="error"><span>Argument of type 'number' is not assignable to parameter of type 'string'.</span><span class="code">2345</span></span><span class="error-behind">Argument of type 'number' is not assignable to parameter of type 'string'.</span></code><a class="playground-link" href="#play">Try</a></div></pre>`;
    const result = await convert(htmlPage(articleBody(codeHtml, 'Code Sample'), { title: 'Code Sample' }));
    assert.ok(
      result.markdown.includes(
        [
          '```ts',
          '// Would be a runtime error if executed!',
          'greet(42);',
          "Argument of type 'number' is not assignable to parameter of type 'string'. 2345",
          '```',
        ].join('\n'),
      ),
      `unexpected code output:\n${result.markdown}`,
    );
    assert.equal(result.markdown.split('Argument of type').length - 1, 1, 'deduplicate error-behind copy');
    assert.ok(!result.markdown.includes('Try'), 'Try playground button must not leak into markdown');
  });

  it('keeps the full inline <code> content inside a <pre>', async () => {
    const codeHtml = `<pre class="synopsis"><code>non_recursive_term UNION [ ALL | DISTINCT ] recursive_term</code></pre>`;
    const result = await convert(htmlPage(articleBody(codeHtml, 'SELECT'), { title: 'SELECT' }));
    assert.ok(
      result.markdown.includes('non_recursive_term UNION [ ALL | DISTINCT ] recursive_term'),
      `pre content was truncated:\n${result.markdown}`,
    );
  });

  it('detects MediaWiki syntax-highlight language classes and normalizes pycon', async () => {
    const codeHtml = `
      <div class="mw-highlight mw-highlight-lang-python"><pre>print("hi")</pre></div>
      <div class="mw-highlight mw-highlight-lang-pycon"><pre>&gt;&gt;&gt; 1 + 1</pre></div>`;
    const result = await convert(htmlPage(articleBody(codeHtml, 'Code Languages'), {
      title: 'Code Languages',
    }));
    assert.equal(result.markdown.split('```python').length - 1, 2);
    assert.ok(result.markdown.includes('print("hi")'));
    assert.ok(result.markdown.includes('>>> 1 + 1'));
    assert.ok(!result.markdown.includes('```pycon'));
  });

  it('extracts raw TeX from KaTeX, MathJax, MathML and Parsoid markup', async () => {
    const mathHtml = `
      <p>Inline KaTeX: <span class="katex"><span class="katex-mathml"><math><semantics><mrow></mrow><annotation encoding="application/x-tex">x^2 + y_1</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">x2y1</span></span> end.</p>
      <div class="katex-display"><span class="katex"><span class="katex-mathml"><math display="block"><semantics><mrow></mrow><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math></span><span class="katex-html" aria-hidden="true">a/b</span></span></div>
      <p>MathJax script inline: <span class="MathJax">x <script type="math/tex">a_1 + b</script></span>.</p>
      <p>MathJax display: <span class="MathJax_Display"><script type="math/tex; mode=display">\\sum_{i=1}^n i</script></span></p>
      <p>Parsoid inline: <math class="mwe-math-element mwe-math-element-inline" data-mw='{"name":"math","attrs":{},"body":{"extsrc":"a^2 + b^2"}}'><mi>a</mi></math>.</p>
      <math class="mwe-math-element mwe-math-element-block" display="block" data-mw='{"name":"math","attrs":{"display":"block"},"body":{"extsrc":"\\\\int_0^1 x dx"}}'><mi>int</mi></math>
      <p>Generic MathML annotation: <math><semantics><mrow></mrow><annotation encoding="application/x-tex">\\sqrt{2}</annotation></semantics></math>.</p>`;
    const result = await convert(htmlPage(articleBody(mathHtml, 'Math Sample'), { title: 'Math Sample' }));
    const expected = [
      'Inline KaTeX: $x^2 + y_1$ end.',
      '$$\\frac{a}{b}$$',
      'MathJax script inline: $a_1 + b$.',
      '$$\\sum_{i=1}^n i$$',
      'Parsoid inline: $a^2 + b^2$.',
      '$$\\int_0^1 x dx$$',
      'Generic MathML annotation: $\\sqrt{2}$.',
    ];
    for (const snippet of expected) {
      assert.ok(result.markdown.includes(snippet), `missing math snippet ${snippet}:\n${result.markdown}`);
    }
    assert.ok(!result.markdown.includes('x2y1'), 'KaTeX HTML glyph fallback must be removed');
    assert.ok(!result.markdown.includes('\\_'), 'raw TeX underscores must not be escaped');
  });

  it('handles lazy images, srcset/picture, spacer images, and resolves links', async () => {
    const mediaHtml = `
      <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="/images/lazy.jpg" alt="Lazy loaded">
      <img data-srcset="/images/a-400.jpg 400w, /images/a-1200.jpg 1200w" alt="Srcset image">
      <picture><source srcset="/images/p-800.webp 800w, /images/p-1600.webp 1600w" type="image/webp"><img alt="Picture image"></picture>
      <img src="/images/s.gif" height="1" width="40" alt="">
      <img src="/images/pixel.gif" width="1" height="1">
      <img src="/images/avatar.png" width="40" height="40" alt="Avatar">
      <p><a href="/relative/page">Relative link</a> and <a href="../up.html">Up link</a> and <a href="//cdn.example.test/file.pdf">Protocol link</a> and <a href="mailto:a@b.com">Mail</a> and <a href="javascript:void(0)">JS</a> and <a href="#section">Anchor</a></p>`;
    const result = await convert(htmlPage(articleBody(mediaHtml, 'Media Sample'), {
      title: 'Media Sample',
    }));
    const markdown = result.markdown;
    assert.ok(markdown.includes(`![Lazy loaded](${origin}/images/lazy.jpg)`));
    assert.ok(markdown.includes(`![Srcset image](${origin}/images/a-1200.jpg)`));
    assert.ok(markdown.includes(`![Picture image](${origin}/images/p-1600.webp)`));
    assert.ok(markdown.includes(`![Avatar](${origin}/images/avatar.png)`));
    assert.ok(!markdown.includes('s.gif'));
    assert.ok(!markdown.includes('pixel.gif'));
    assert.ok(!markdown.includes('R0lGOD'));

    assert.ok(markdown.includes(`[Relative link](${origin}/relative/page)`));
    assert.ok(markdown.includes(`[Up link](${origin}/up.html)`));
    assert.ok(markdown.includes('[Protocol link](http://cdn.example.test/file.pdf)'));
    assert.ok(markdown.includes('[Mail](mailto:a@b.com)'));
    assert.ok(markdown.includes('[Anchor](#section)'));
    assert.ok(!markdown.includes('javascript:'));
  });

  it('converts single-row layout tables to paragraphs and loose tables with captions to GFM', async () => {
    const tableHtml = `
      <table><tbody><tr><td><p>Post title</p></td><td>123 points</td><td>45 comments</td></tr></tbody></table>
      <table><caption>Summary</caption><tbody><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>`;
    const result = await convert(htmlPage(articleBody(tableHtml, 'Tables'), { title: 'Tables' }));
    const markdown = result.markdown;
    assert.ok(markdown.includes('Post title\n\n123 points\n\n45 comments'), markdown);
    assert.ok(markdown.includes('**Summary**'));
    assert.ok(markdown.includes('| A | B |'));
    assert.ok(markdown.includes('| 1 | 2 |'));
    assert.ok(!markdown.includes('<table'));
    assert.ok(!markdown.includes('<caption'));
  });

  it('flattens nested layout tables without leaking raw HTML', async () => {
    const nestedHtml = `
      <table><tbody>
        <tr><td colspan="3">Python 逻辑运算</td></tr>
        <tr>
          <td><table><caption>NOT(A)</caption><tbody><tr><th>A</th><th>¬A</th></tr><tr><td>F</td><td>T</td></tr></tbody></table></td>
          <td><table><caption>AND(A, B)</caption><tbody><tr><th>A</th><th>B</th></tr><tr><td>F</td><td>F</td></tr></tbody></table></td>
        </tr>
      </tbody></table>`;
    const result = await convert(htmlPage(articleBody(nestedHtml, 'Nested Tables'), {
      title: 'Nested Tables',
    }));
    const markdown = result.markdown;
    assert.ok(!markdown.includes('<table'), markdown);
    assert.ok(!markdown.includes('</table>'), markdown);
    assert.ok(markdown.includes('Python 逻辑运算'));
    assert.ok(markdown.includes('**NOT(A)**'));
    assert.ok(markdown.includes('**AND(A, B)**'));
    assert.ok(markdown.includes('| A | ¬A |'));
    assert.ok(markdown.includes('| F | T |'));
    assert.ok(markdown.includes('| A | B |'));
    assert.ok(markdown.includes('| F | F |'));
  });

  it('falls back to the content container on non-readerable pages without site chrome', async () => {
    const result = await convert(
      htmlPage(
        `<nav>Site Navigation Menu</nav>
        <div id="mw-content-text"><p>Short article body.</p><p>Another short sentence.</p></div>
        <footer>Footer junk</footer>`,
        { title: 'Short Page' },
      ),
    );
    assert.equal(result.title, 'Short Page');
    assert.ok(result.markdown.startsWith('# Short Page\n\n'));
    assert.ok(result.markdown.includes('Short article body.'));
    assert.ok(result.markdown.includes('Another short sentence.'));
    assert.ok(!result.markdown.includes('Site Navigation Menu'));
    assert.ok(!result.markdown.includes('Footer junk'));
  });

  it('uses a clean og:title prefix when the page title appends author/site descriptors', async () => {
    const result = await convert(
      htmlPage(
        `<article><h1>The Road Not Taken</h1><p>${FILLER}</p><p>Two roads diverged in a yellow wood.</p></article>`,
        {
          title: 'The Road Not Taken by Robert Frost - Poems | Academy of American Poets',
          head: `<meta property="og:title" content="The Road Not Taken"><meta property="og:site_name" content="Poets.org">`,
        },
      ),
    );
    assert.equal(result.title, 'The Road Not Taken');
    assert.ok(result.markdown.startsWith('# The Road Not Taken\n\n'));
  });

  it('strips leading bidi marks and uses og:title for film pages with bullet descriptors', async () => {
    const result = await convert(
      htmlPage(
        `<main><h1>The Shawshank Redemption</h1><article><p>${FILLER}</p><p>Synopsis text.</p></article></main>`,
        {
          title:
            '\u200eThe Shawshank Redemption (1994) directed by Frank Darabont • Reviews, film + cast • Letterboxd',
          head: `<meta property="og:title" content="The Shawshank Redemption (1994)"><meta property="og:site_name" content="Letterboxd">`,
        },
      ),
    );
    assert.equal(result.title, 'The Shawshank Redemption (1994)');
    assert.ok(result.markdown.startsWith('# The Shawshank Redemption (1994)\n\n'));
  });

  it('prefers the H1 over a parenthetical site suffix in the page title', async () => {
    const result = await convert(
      htmlPage(
        `<article><h1>Immanuel Kant</h1><p>${FILLER}</p><h2>Life</h2><p>Biography text.</p></article>`,
        { title: 'Immanuel Kant (Stanford Encyclopedia of Philosophy)' },
      ),
    );
    assert.equal(result.title, 'Immanuel Kant');
    assert.ok(result.markdown.startsWith('# Immanuel Kant\n\n'));
  });

  it('does not let a longer heading that only starts with a short title suppress the prepended H1', async () => {
    const result = await convert(
      htmlPage(
        `<article><p>${FILLER}</p><h2>Array indices</h2><p>Array indexing details.</p></article>`,
        { title: 'Array' },
      ),
    );
    assert.equal(result.title, 'Array');
    assert.ok(result.markdown.startsWith('# Array\n\n'), result.markdown.slice(0, 120));
    assert.ok(result.markdown.includes('## Array indices'));
    assert.ok(!/^# Array indices$/m.test(result.markdown));
  });

  it('keeps the article header hero, heading and description when header classes look unlikely', async () => {
    const result = await convert(
      htmlPage(
        `<main id="site-main">
          <section class="post__header">
            <div class="post-header-image"><picture><source srcset="/images/lasagne.jpg 440w" type="image/jpeg"><img src="/images/lasagne.jpg" alt="Classic lasagne in a dish" width="440" height="399"></picture></div>
            <div class="post-header__body" role="banner">
              <h1>Classic Lasagne</h1>
              <p>Kids will love this easy pasta bake.</p>
            </div>
          </section>
          <section class="method-steps"><h2>Method</h2><p>${FILLER}</p><p>Serve warm.</p></section>
        </main>`,
        {
          title: 'Classic Lasagne Recipe | Good Food',
          head: `<meta property="og:title" content="Classic Lasagne"><meta property="og:site_name" content="Good Food">`,
        },
      ),
    );
    assert.equal(result.title, 'Classic Lasagne');
    assert.ok(result.markdown.startsWith('# Classic Lasagne\n\n'));
    assert.ok(result.markdown.includes(`![Classic lasagne in a dish](${origin}/images/lasagne.jpg)`));
    assert.ok(result.markdown.includes('Kids will love this easy pasta bake.'));
    assert.ok(result.markdown.includes('## Method'));
  });

  it('preserves poem line breaks and stanza spacing', async () => {
    const poemHtml = `<div class="poem">
      <div class="stanza"><p>Two roads diverged in a yellow wood,<br>And sorry I could not travel both<br>And be one traveler, long I stood</p></div>
      <div class="stanza"><p>Then took the other, as just as fair,<br>And having perhaps the better claim</p></div>
    </div>`;
    const result = await convert(
      htmlPage(articleBody(poemHtml, 'The Road Not Taken'), { title: 'The Road Not Taken' }),
    );
    assert.ok(
      result.markdown.includes(
        'Two roads diverged in a yellow wood,  \nAnd sorry I could not travel both  \nAnd be one traveler, long I stood',
      ),
      result.markdown,
    );
    assert.ok(result.markdown.includes('\n\nThen took the other, as just as fair,  \nAnd having perhaps the better claim'));
  });
});
