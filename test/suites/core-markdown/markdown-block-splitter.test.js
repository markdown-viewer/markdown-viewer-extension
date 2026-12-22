import { describe, it } from 'node:test';
import assert from 'node:assert';

import {
  splitMarkdownIntoBlocks,
  splitMarkdownIntoBlocksWithLines,
} from '../../../src/core/markdown-block-splitter.ts';

describe('markdown-block-splitter', () => {
  describe('Basic Elements', () => {
    it('should handle simple paragraph', () => {
      const result = splitMarkdownIntoBlocks('Hello world');
      assert.deepStrictEqual(result, ['Hello world']);
    });

    it('should handle heading', () => {
      const result = splitMarkdownIntoBlocks('# Title');
      assert.deepStrictEqual(result, ['# Title']);
    });

    it('should handle heading with paragraph', () => {
      const result = splitMarkdownIntoBlocks('# Title\n\nSome text');
      assert.deepStrictEqual(result, ['# Title', 'Some text']);
    });

    it('should handle multiple headings', () => {
      const result = splitMarkdownIntoBlocks('# H1\n\n## H2\n\n### H3');
      assert.deepStrictEqual(result, ['# H1', '## H2', '### H3']);
    });

    it('should handle empty input', () => {
      const result = splitMarkdownIntoBlocks('');
      assert.deepStrictEqual(result, []);
    });

    it('should handle only whitespace lines', () => {
      const result = splitMarkdownIntoBlocks('\n\n\n');
      assert.deepStrictEqual(result, []);
    });
  });

  describe('Code Blocks', () => {
    it('should handle fenced code block with backticks', () => {
      const result = splitMarkdownIntoBlocks('```js\ncode\n```');
      assert.deepStrictEqual(result, ['```js\ncode\n```']);
    });

    it('should handle fenced code block with tildes', () => {
      const result = splitMarkdownIntoBlocks('~~~python\nprint("hi")\n~~~');
      assert.deepStrictEqual(result, ['~~~python\nprint("hi")\n~~~']);
    });

    it('should handle code block with more backticks', () => {
      const result = splitMarkdownIntoBlocks('````\n```\ncode\n```\n````');
      assert.deepStrictEqual(result, ['````\n```\ncode\n```\n````']);
    });

    it('should handle indented code', () => {
      const result = splitMarkdownIntoBlocks('    code line 1\n    code line 2');
      assert.deepStrictEqual(result, ['    code line 1\n    code line 2']);
    });

    it('should handle code block between paragraphs', () => {
      const result = splitMarkdownIntoBlocks('Text\n\n```js\ncode\n```\n\nMore text');
      assert.deepStrictEqual(result, ['Text', '```js\ncode\n```', 'More text']);
    });
  });

  describe('Math Blocks', () => {
    it('should handle math block', () => {
      const result = splitMarkdownIntoBlocks('$$\nx=1\n$$');
      assert.deepStrictEqual(result, ['$$\nx=1\n$$']);
    });

    it('should handle multi-line math', () => {
      const result = splitMarkdownIntoBlocks('$$\na + b\n= c\n$$');
      assert.deepStrictEqual(result, ['$$\na + b\n= c\n$$']);
    });
  });

  describe('Tables', () => {
    it('should handle simple table', () => {
      const result = splitMarkdownIntoBlocks('| a | b |\n|---|---|\n| 1 | 2 |');
      assert.deepStrictEqual(result, ['| a | b |\n|---|---|\n| 1 | 2 |']);
    });

    it('should handle table with text after', () => {
      const result = splitMarkdownIntoBlocks('| a | b |\n|---|---|\n| 1 | 2 |\n\nParagraph');
      assert.deepStrictEqual(result, ['| a | b |\n|---|---|\n| 1 | 2 |', 'Paragraph']);
    });
  });

  describe('Blockquotes', () => {
    it('should handle single blockquote', () => {
      const result = splitMarkdownIntoBlocks('> quote');
      assert.deepStrictEqual(result, ['> quote']);
    });

    it('should handle multi-line blockquote', () => {
      const result = splitMarkdownIntoBlocks('> quote\n> more');
      assert.deepStrictEqual(result, ['> quote\n> more']);
    });

    it('should handle blockquote with text after', () => {
      const result = splitMarkdownIntoBlocks('> quote\n\nParagraph');
      assert.deepStrictEqual(result, ['> quote', 'Paragraph']);
    });
  });

  describe('Lists', () => {
    it('should handle unordered list with dash', () => {
      const result = splitMarkdownIntoBlocks('- item1\n- item2');
      assert.deepStrictEqual(result, ['- item1\n- item2']);
    });

    it('should handle ordered list', () => {
      const result = splitMarkdownIntoBlocks('1. first\n2. second');
      assert.deepStrictEqual(result, ['1. first\n2. second']);
    });

    it('should handle unordered list with asterisks', () => {
      const result = splitMarkdownIntoBlocks('* item1\n* item2');
      assert.deepStrictEqual(result, ['* item1\n* item2']);
    });

    it('should handle unordered list with plus', () => {
      const result = splitMarkdownIntoBlocks('+ item1\n+ item2');
      assert.deepStrictEqual(result, ['+ item1\n+ item2']);
    });

    it('should handle nested list', () => {
      const result = splitMarkdownIntoBlocks('- item1\n  - nested\n- item2');
      assert.deepStrictEqual(result, ['- item1\n  - nested\n- item2']);
    });

    it('should handle list then code', () => {
      const result = splitMarkdownIntoBlocks('- item1\n- item2\n\n```\ncode\n```');
      assert.deepStrictEqual(result, ['- item1\n- item2', '```\ncode\n```']);
    });

    it('should handle Unicode bullet •', () => {
      const result = splitMarkdownIntoBlocks('\t•\tItem one\n\t•\tItem two\n\t•\tItem three');
      assert.deepStrictEqual(result, ['\t•\tItem one\n\t•\tItem two\n\t•\tItem three']);
    });

    it('should handle mixed standard and Unicode bullets', () => {
      const result = splitMarkdownIntoBlocks('- Standard item\n\t•\tUnicode item\n- Another standard');
      assert.deepStrictEqual(result, ['- Standard item\n\t•\tUnicode item\n- Another standard']);
    });

    it('should handle loose list with description lines', () => {
      const result = splitMarkdownIntoBlocks('\t•\t标题一\n这是描述内容\n\t•\t标题二\n这是另一个描述');
      assert.deepStrictEqual(result, ['\t•\t标题一\n这是描述内容\n\t•\t标题二\n这是另一个描述']);
    });

    it('should handle loose list followed by heading', () => {
      const result = splitMarkdownIntoBlocks('\t•\tItem one\nDescription\n\t•\tItem two\n\n## Heading');
      assert.deepStrictEqual(result, ['\t•\tItem one\nDescription\n\t•\tItem two', '## Heading']);
    });

    it('should handle other Unicode bullets ◦ ▪ ○ ●', () => {
      const result = splitMarkdownIntoBlocks('\t◦\tItem A\n\t▪\tItem B\n\t○\tItem C\n\t●\tItem D');
      assert.deepStrictEqual(result, ['\t◦\tItem A\n\t▪\tItem B\n\t○\tItem C\n\t●\tItem D']);
    });
  });

  describe('HTML Blocks', () => {
    it('should handle simple div', () => {
      const result = splitMarkdownIntoBlocks('<div>\nHello\n</div>\n');
      assert.deepStrictEqual(result, ['<div>\nHello\n</div>\n']);
    });

    it('should keep contiguous html tags in a single block', () => {
      const markdown = [
        '<style>',
        '.kb-wireframe {',
        '  color: #333;',
        '  background: linear-gradient(',
        '    180deg,',
        '    #fff,',
        '    #eee',
        '  );',
        '}',
        '</style>',
        '<div class="kb-wireframe">',
        '  <div>Hello</div>',
        '</div>',
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<style>',
            '.kb-wireframe {',
            '  color: #333;',
            '  background: linear-gradient(',
            '    180deg,',
            '    #fff,',
            '    #eee',
            '  );',
            '}',
            '</style>',
            '<div class="kb-wireframe">',
            '  <div>Hello</div>',
            '</div>'
          ].join('\n'),
          startLine: 0,
        }
      ]);
    });

    it('should stop html block at a blank line before following markdown', () => {
      const markdown = [
        '<style>',
        '.kb-wireframe { color: #333; }',
        '</style>',
        '',
        'Paragraph after a blank line.'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<style>',
            '.kb-wireframe { color: #333; }',
            '</style>',
            ''
          ].join('\n'),
          startLine: 0,
        },
        {
          content: 'Paragraph after a blank line.',
          startLine: 4,
        }
      ]);
    });

    it('should stop html block at a blank line before following html block', () => {
      const markdown = [
        '<style>',
        '.kb-wireframe { color: #333; }',
        '</style>',
        '',
        '<div>Hello</div>'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<style>',
            '.kb-wireframe { color: #333; }',
            '</style>',
            ''
          ].join('\n'),
          startLine: 0,
        },
        {
          content: '<div>Hello</div>',
          startLine: 4,
        }
      ]);
    });

    it('should not absorb non-html markdown lines into a contiguous html block', () => {
      const markdown = [
        '<style>',
        '.kb-wireframe { color: #333; }',
        '</style>',
        'Plain markdown text without a blank line first.'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<style>',
            '.kb-wireframe { color: #333; }',
            '</style>'
          ].join('\n'),
          startLine: 0,
        },
        {
          content: 'Plain markdown text without a blank line first.',
          startLine: 3,
        }
      ]);
    });

    it('should not absorb a heading immediately after html closes', () => {
      const markdown = [
        '<style>',
        '.kb-wireframe { color: #333; }',
        '</style>',
        '## Heading'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<style>',
            '.kb-wireframe { color: #333; }',
            '</style>'
          ].join('\n'),
          startLine: 0,
        },
        {
          content: '## Heading',
          startLine: 3,
        }
      ]);
    });

    it('should handle html comment', () => {
      const result = splitMarkdownIntoBlocks('<!-- comment -->\n');
      assert.deepStrictEqual(result, ['<!-- comment -->\n']);
    });

    it('should keep a multi-line comment with blank lines as one block', () => {
      const md = '<!--\n**bold**\n\n1. item\n2. item\n-->\n\nAfter';
      const result = splitMarkdownIntoBlocks(md);
      assert.deepStrictEqual(result, ['<!--\n**bold**\n\n1. item\n2. item\n-->\n', 'After']);
    });

    it('should keep a comment with a heading and blank lines as one block', () => {
      const md = 'Intro\n\n<!--\n### 4.5 Title\n\n- a\n\n- b\n-->\n\n---';
      const result = splitMarkdownIntoBlocks(md);
      assert.strictEqual(result.length, 3);
      assert.ok(result[1].startsWith('<!--') && result[1].includes('-->'));
      assert.strictEqual(result[2], '---');
    });

    it('should end a single-line comment at the closing marker', () => {
      const result = splitMarkdownIntoBlocks('<!-- c -->\ntext');
      assert.deepStrictEqual(result, ['<!-- c -->', 'text']);
    });

    it('should treat an unclosed comment as running to the end', () => {
      const result = splitMarkdownIntoBlocks('<!--\na\n\nb');
      assert.deepStrictEqual(result, ['<!--\na\n\nb']);
    });

    it('should handle nested html', () => {
      const result = splitMarkdownIntoBlocks('<div>\n  <div>\n    Text\n  </div>\n</div>\n');
      assert.deepStrictEqual(result, ['<div>\n  <div>\n    Text\n  </div>\n</div>\n']);
    });

    it('should handle html without trailing newline', () => {
      const result = splitMarkdownIntoBlocks('<div>\ncontent\n</div>');
      assert.deepStrictEqual(result, ['<div>\ncontent\n</div>']);
    });

    it('should handle heading then html', () => {
      const result = splitMarkdownIntoBlocks('#### Title\n\n<div>\n  Text\n</div>\n');
      assert.deepStrictEqual(result, ['#### Title', '<div>\n  Text\n</div>\n']);
    });

    it('should keep a div with blank lines as one block', () => {
      const markdown = [
        '<div class="card">',
        '  <h2>Title</h2>',
        '',
        '  <p>Body</p>',
        '</div>',
        '',
        'After'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: [
            '<div class="card">',
            '  <h2>Title</h2>',
            '',
            '  <p>Body</p>',
            '</div>',
            ''
          ].join('\n'),
          startLine: 0,
        },
        {
          content: 'After',
          startLine: 6,
        }
      ]);
    });

    it('should keep markdown-looking lines inside html with blank lines as raw html', () => {
      const markdown = [
        '<div>',
        '',
        '  plain text',
        '',
        '</div>',
        '',
        'After'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.deepStrictEqual(result, [
        {
          content: ['<div>', '', '  plain text', '', '</div>', ''].join('\n'),
          startLine: 0,
        },
        {
          content: 'After',
          startLine: 6,
        }
      ]);
    });

    it('should keep nested elements with blank lines as one block', () => {
      const markdown = [
        '<div title="a > b">',
        '  <div>',
        '',
        '    inner',
        '  </div>',
        '</div>',
        '',
        'After'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);

      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].startLine, 0);
      assert.ok(result[0].content.includes('    inner'));
      assert.ok(result[0].content.trimEnd().endsWith('</div>'));
      assert.strictEqual(result[1].content, 'After');
      assert.strictEqual(result[1].startLine, 7);
    });

    it('should ignore tags inside nested raw-text elements and comments', () => {
      const markdown = [
        '<div>',
        '  <style>',
        '    .a { color: red; }',
        '',
        '    .b { color: blue; }',
        '  </style>',
        '  <!-- </div> -->',
        '',
        '  <p>ok</p>',
        '</div>'
      ].join('\n');

      const result = splitMarkdownIntoBlocks(markdown);
      assert.deepStrictEqual(result, [markdown]);
    });

    it('should end a closed html element before a following heading without a blank line', () => {
      const markdown = '<div>\ncontent\n</div>\n## Heading';
      const result = splitMarkdownIntoBlocks(markdown);
      assert.deepStrictEqual(result, ['<div>\ncontent\n</div>', '## Heading']);
    });

    it('should fall back to a blank-line end when html is never closed', () => {
      const result = splitMarkdownIntoBlocks('<div>\nline\n\nAfter');
      assert.deepStrictEqual(result, ['<div>\nline\n', 'After']);
    });
  });

  describe('HTML Block Splitting Edge Cases', () => {
    it('should keep a table with blank lines and indented rows as one block', () => {
      const markdown = [
        '<table>',
        '',
        '    <tr>',
        '',
        '        <td>Hi</td>',
        '',
        '    </tr>',
        '',
        '</table>',
        '',
        'After'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].startLine, 0);
      assert.strictEqual(result[0].content, [
        '<table>',
        '',
        '    <tr>',
        '',
        '        <td>Hi</td>',
        '',
        '    </tr>',
        '',
        '</table>',
        ''
      ].join('\n'));
      assert.strictEqual(result[1].content, 'After');
      assert.strictEqual(result[1].startLine, 10);
    });

    it('should keep a table with blank lines and unindented rows as one block', () => {
      const markdown = '<table>\n\n<tr>\n\n<td>Hi</td>\n\n</tr>\n\n</table>';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should keep a style block adjacent to a card with blank lines as one block', () => {
      const markdown = [
        '<style>',
        '.card { color: red; }',
        '</style>',
        '<div class="card">',
        '',
        '  <p>hi</p>',
        '',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should keep a style block and a following card separated by a blank line as separate blocks', () => {
      const markdown = [
        '<style>',
        '.card { color: red; }',
        '</style>',
        '',
        '<div class="card">',
        '',
        '  <p>hi</p>',
        '',
        '</div>'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);
      assert.deepStrictEqual(result, [
        {
          content: ['<style>', '.card { color: red; }', '</style>', ''].join('\n'),
          startLine: 0,
        },
        {
          content: ['<div class="card">', '', '  <p>hi</p>', '', '</div>'].join('\n'),
          startLine: 4,
        },
      ]);
    });

    it('should keep heading, fence, and list syntax inside html with blank lines as raw html', () => {
      const markdown = [
        '<div class="note">',
        '',
        '# not a heading',
        '',
        '```js',
        'const x = 1;',
        '```',
        '',
        '- not a list',
        '',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should tolerate omitted end tags inside a closed html element', () => {
      const markdown = [
        '<div>',
        '  <ul>',
        '    <li>one',
        '    <li>two',
        '  </ul>',
        '',
        '  <p>para one',
        '  <p>para two',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should ignore closing tags inside attributes, scripts, and textareas', () => {
      const markdown = [
        '<div data-x="</div>">',
        '  <script>',
        '    if (a < b) { /* </div> */ }',
        '',
        '    const s = "</div>";',
        '  </script>',
        '  <textarea>',
        '',
        '    </div>',
        '  </textarea>',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should skip comments and CDATA sections while balancing html', () => {
      const markdown = [
        '<div>',
        '  <!--',
        '  <p>commented out</p>',
        '',
        '  </div>',
        '  -->',
        '  <![CDATA[',
        '    <div>not markup</div>',
        '  ]]>',
        '',
        '  still inside',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should handle multiline opening tags and case-insensitive closing tags', () => {
      const markdown = [
        '<DIV',
        '  class="card"',
        '  title="a > b"',
        '>',
        '',
        '  content',
        '',
        '</div >',
        '',
        'After'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].content, [
        '<DIV',
        '  class="card"',
        '  title="a > b"',
        '>',
        '',
        '  content',
        '',
        '</div >',
        ''
      ].join('\n'));
      assert.strictEqual(result[1].content, 'After');
      assert.strictEqual(result[1].startLine, 9);
    });

    it('should treat whitespace-only lines inside html as blank lines', () => {
      const markdown = '<div>\n   \n\t\ncontent\n \n</div>';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should keep html with blank lines across CRLF line endings as one block', () => {
      const markdown = ['<div>', '', '<p>a</p>', '', '</div>', '', 'After'].join('\r\n');
      const result = splitMarkdownIntoBlocksWithLines(markdown);
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].content.replace(/\r/g, ''), '<div>\n\n<p>a</p>\n\n</div>\n');
      assert.strictEqual(result[1].content, 'After');
      assert.strictEqual(result[1].startLine, 6);
    });

    it('should end a closed html element before a following plain paragraph without a blank line', () => {
      const result = splitMarkdownIntoBlocks('<div>\ncontent\n</div>\nAfter');
      assert.deepStrictEqual(result, ['<div>\ncontent\n</div>', 'After']);
    });

    it('should keep adjacent sibling html elements without blank line in one block', () => {
      const markdown = '<div>A</div>\n<div>B</div>';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should keep sibling html elements separated by a blank line as separate blocks', () => {
      assert.deepStrictEqual(
        splitMarkdownIntoBlocks('<div>A</div>\n\n<div>B</div>'),
        ['<div>A</div>\n', '<div>B</div>']
      );
    });

    it('should fall back to blank-line splitting when nested tags are unbalanced', () => {
      const result = splitMarkdownIntoBlocks('<div>\n<div>\n</div>\n\nAfter');
      assert.deepStrictEqual(result, ['<div>\n<div>\n</div>\n', 'After']);
    });

    it('should ignore stray closing tags inside an otherwise closed root element', () => {
      const markdown = '<div>\n</span>\n\ncontent\n</div>';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should not let an unclosed html element swallow the next html block', () => {
      const result = splitMarkdownIntoBlocks('<div>\nline\n\n<p>next</p>');
      assert.deepStrictEqual(result, ['<div>\nline\n', '<p>next</p>']);
    });

    it('should fall back for void and self-closing root elements', () => {
      assert.deepStrictEqual(
        splitMarkdownIntoBlocks('<hr>\n\nAfter'),
        ['<hr>\n', 'After']
      );
      assert.deepStrictEqual(
        splitMarkdownIntoBlocks('<div />\n\nAfter'),
        ['<div />\n', 'After']
      );
    });

    it('should ignore void and self-closing tags inside an html element', () => {
      const markdown = [
        '<div>',
        '  <br>',
        '  <img src="x.png">',
        '  <hr />',
        '',
        '  <span>text</span>',
        '</div>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });

    it('should keep accurate line numbers across multiple html blocks with blank lines', () => {
      const markdown = [
        '<div>',
        'a',
        '',
        'b',
        '</div>',
        '',
        'Middle',
        '',
        '<section>',
        'c',
        '',
        'd',
        '</section>'
      ].join('\n');

      const result = splitMarkdownIntoBlocksWithLines(markdown);
      assert.strictEqual(result.length, 3);
      assert.strictEqual(result[0].startLine, 0);
      assert.strictEqual(result[1].startLine, 6);
      assert.strictEqual(result[1].content, 'Middle');
      assert.strictEqual(result[2].startLine, 8);
      assert.strictEqual(result[2].content, ['<section>', 'c', '', 'd', '</section>'].join('\n'));
    });

    it('should keep CDATA and processing-instruction blocks across blank lines', () => {
      const cdata = '<![CDATA[\n\nfoo\n\n]]>\n\nAfter';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(cdata), ['<![CDATA[\n\nfoo\n\n]]>\n', 'After']);

      const pi = '<?php\n\n$foo = 1;\n\n?>\n\nAfter';
      assert.deepStrictEqual(splitMarkdownIntoBlocks(pi), ['<?php\n\n$foo = 1;\n\n?>\n', 'After']);
    });

    it('should not treat html inside a fenced code block as an html block', () => {
      const markdown = [
        '```html',
        '<div class="card">',
        '',
        '  <p>hi</p>',
        '</div>',
        '```',
        '',
        'After'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [
        ['```html', '<div class="card">', '', '  <p>hi</p>', '</div>', '```'].join('\n'),
        'After'
      ]);
    });

    it('should not treat inline html tags as block-level html', () => {
      const result = splitMarkdownIntoBlocks('<span>inline</span>\n\n<span>more</span>');
      assert.deepStrictEqual(result, ['<span>inline</span>', '<span>more</span>']);
    });

    it('should keep details with summary and blank lines as one block', () => {
      const markdown = [
        '<details>',
        '  <summary>More</summary>',
        '',
        '  <p>Body</p>',
        '',
        '</details>'
      ].join('\n');

      assert.deepStrictEqual(splitMarkdownIntoBlocks(markdown), [markdown]);
    });
  });

  describe('Front Matter', () => {
    it('should handle front matter', () => {
      const result = splitMarkdownIntoBlocks('---\ntitle: Test\n---\n\nContent');
      assert.deepStrictEqual(result, ['---\ntitle: Test\n---', 'Content']);
    });

    it('should handle front matter with yaml', () => {
      const result = splitMarkdownIntoBlocks('---\ntitle: Test\nauthor: Me\n---\n\n# Heading');
      assert.deepStrictEqual(result, ['---\ntitle: Test\nauthor: Me\n---', '# Heading']);
    });
  });

  describe('Mixed Content', () => {
    it('should handle heading and paragraph', () => {
      const result = splitMarkdownIntoBlocks('# Heading\n\nParagraph');
      assert.deepStrictEqual(result, ['# Heading', 'Paragraph']);
    });

    it('should handle complex mixed content', () => {
      const result = splitMarkdownIntoBlocks('# Heading\n\nParagraph\n\n```js\ncode\n```\n\n> quote');
      assert.deepStrictEqual(result, ['# Heading', 'Paragraph', '```js\ncode\n```', '> quote']);
    });

    it('should handle horizontal rule', () => {
      const result = splitMarkdownIntoBlocks('---');
      assert.deepStrictEqual(result, ['---']);
    });

    it('should handle horizontal rule between text', () => {
      const result = splitMarkdownIntoBlocks('Text\n\n---\n\nMore');
      assert.deepStrictEqual(result, ['Text', '---', 'More']);
    });
  });

  describe('Line Numbers', () => {
    it('should return correct line numbers', () => {
      const result = splitMarkdownIntoBlocksWithLines('# Title\n\nParagraph\n\n```js\ncode\n```');
      assert.strictEqual(result.length, 3);
      assert.strictEqual(result[0].startLine, 0);
      assert.strictEqual(result[0].content, '# Title');
      assert.strictEqual(result[1].startLine, 2);
      assert.strictEqual(result[1].content, 'Paragraph');
      assert.strictEqual(result[2].startLine, 4);
      assert.strictEqual(result[2].content, '```js\ncode\n```');
    });

    it('should handle front matter line numbers', () => {
      const result = splitMarkdownIntoBlocksWithLines('---\ntitle: Test\n---\n\n# Heading');
      assert.strictEqual(result.length, 2);
      assert.strictEqual(result[0].startLine, 0);
      assert.strictEqual(result[1].startLine, 4);
    });
  });
});
