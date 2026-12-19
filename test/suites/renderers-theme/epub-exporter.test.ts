/**
 * EPUB exporter unit tests — pure helpers (no DOM required).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { toEpubFilename } from '../../../src/exporters/epub-utils.ts';
import { rewriteImagesForEpub } from '../../../src/exporters/epub-exporter.ts';

describe('toEpubFilename', () => {
  it('appends the .epub extension when missing', () => {
    assert.strictEqual(toEpubFilename('My Book'), 'My Book.epub');
    assert.strictEqual(toEpubFilename('book'), 'book.epub');
    assert.strictEqual(toEpubFilename(''), 'book.epub');
  });

  it('keeps an existing .epub extension (case-insensitive)', () => {
    assert.strictEqual(toEpubFilename('My Book.epub'), 'My Book.epub');
    assert.strictEqual(toEpubFilename('My Book.EPUB'), 'My Book.EPUB');
  });

  it('keeps other extensions and appends .epub', () => {
    assert.strictEqual(toEpubFilename('book.md'), 'book.md.epub');
  });
});

describe('rewriteImagesForEpub data URL fragments', () => {
  const payload = 'data:image/png;base64,aGVsbG8=';

  it('splits a fragment off the data URL and re-appends it to the packaged href', () => {
    const result = rewriteImagesForEpub(`<img src="${payload}#icon">`, 0);
    assert.strictEqual(result.images.length, 1);
    assert.strictEqual(result.images[0].href, 'images/img-1-1.png');
    assert.ok(result.html.includes('src="images/img-1-1.png#icon"'));
  });

  it('dedupes payloads that differ only by fragment and keeps `$` fragment text literal', () => {
    const result = rewriteImagesForEpub(
      `<img src="${payload}#a"><img src="${payload}#b$&">`,
      1,
    );
    assert.strictEqual(result.images.length, 1);
    assert.strictEqual(result.images[0].href, 'images/img-2-1.png');
    assert.ok(result.html.includes('src="images/img-2-1.png#a"'));
    assert.ok(result.html.includes('src="images/img-2-1.png#b$&"'));
  });
});
