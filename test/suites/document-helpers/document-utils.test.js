import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

import { getCurrentDocumentUrl, toMarkdownFilename, toSaveFilename } from '../../../src/core/document-utils.ts';

function createDocumentStub() {
  return {
    documentElement: {
      dataset: {},
    },
    location: {
      href: 'https://example.com/viewer.html#section',
    },
  };
}

describe('document-utils', () => {
  beforeEach(() => {
    globalThis.document = createDocumentStub();
  });

  it('should embed a directory-qualified viewer filename as file URL', () => {
    // Workspace file paths are tracked separately (dataset.viewerWorkspaceFilePath
    // in viewer-main); getCurrentDocumentUrl embeds whatever filename was set,
    // including subdirectory-qualified names.
    document.documentElement.dataset.viewerFilename = 'demo/demo.slides.md';

    assert.strictEqual(getCurrentDocumentUrl(), 'file:///demo/demo.slides.md');
  });

  it('should fall back to embedded filename when full path is unavailable', () => {
    document.documentElement.dataset.viewerFilename = 'demo.slides.md';

    assert.strictEqual(getCurrentDocumentUrl(), 'file:///demo.slides.md');
  });

  it('should strip hash from real document location', () => {
    assert.strictEqual(getCurrentDocumentUrl(), 'https://example.com/viewer.html');
  });
});

describe('toMarkdownFilename', () => {
  it('should keep .md and .slides.md extensions', () => {
    assert.strictEqual(toMarkdownFilename('readme.md'), 'readme.md');
    assert.strictEqual(toMarkdownFilename('deck.slides.md'), 'deck.slides.md');
  });

  it('should normalize .markdown to .md', () => {
    assert.strictEqual(toMarkdownFilename('notes.markdown'), 'notes.md');
  });

  it('should replace non-markdown extensions with .md', () => {
    assert.strictEqual(toMarkdownFilename('page.html'), 'page.md');
    assert.strictEqual(toMarkdownFilename('notes.txt'), 'notes.md');
  });

  it('should append .md when filename has no extension', () => {
    assert.strictEqual(toMarkdownFilename('article'), 'article.md');
    assert.strictEqual(toMarkdownFilename(''), 'document.md');
  });
});

describe('toSaveFilename', () => {
  it('uses a safe heading only for markdown and preserves the slide suffix', () => {
    assert.strictEqual(toSaveFilename('notes.md', true, '项目 / v1.2?'), '项目 v1.2.md');
    assert.strictEqual(toSaveFilename('deck.slides.md', true, 'Talk.md'), 'Talk.slides.md');
    assert.strictEqual(toSaveFilename('notes.md', true, '.../**'), 'notes.md');
    assert.strictEqual(toSaveFilename('app.ts', false, 'Title'), 'app.ts');
  });

  it('should keep the document name when the content is not markdown', () => {
    // The saved bytes are the file's own source: a .txt log renamed to .md
    // would claim a conversion that never happened.
    assert.strictEqual(toSaveFilename('job-logs.txt', false), 'job-logs.txt');
    assert.strictEqual(toSaveFilename('config.json', false), 'config.json');
    assert.strictEqual(toSaveFilename('flow.mermaid', false), 'flow.mermaid');
  });

  it('should use markdown naming when the content is markdown', () => {
    assert.strictEqual(toSaveFilename('readme.md', true), 'readme.md');
    assert.strictEqual(toSaveFilename('deck.slides.md', true), 'deck.slides.md');
    assert.strictEqual(toSaveFilename('notes.markdown', true), 'notes.md');
    // An HTML page converted by "View as Markdown" saves as markdown.
    assert.strictEqual(toSaveFilename('page.html', true), 'page.md');
  });
});
