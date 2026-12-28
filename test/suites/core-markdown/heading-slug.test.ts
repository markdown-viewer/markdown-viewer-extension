import { describe, it } from 'node:test';
import assert from 'node:assert';

import { findHeadingLine } from '../../../src/utils/heading-slug.ts';

describe('findHeadingLine', () => {
  it('finds a plain heading', () => {
    assert.strictEqual(findHeadingLine('# Intro\n\n## Zażółć gęślą jaźń\n', 'zażółć-gęślą-jaźń'), 2);
  });

  it('matches a heading that contains a link by its rendered text', () => {
    const md = '# Title\n\n## [Docs](https://example.com/docs)\n';
    assert.strictEqual(findHeadingLine(md, 'docs'), 2);
  });

  it('does not count # lines inside fenced code as headings', () => {
    const md = '# Setup\n\n```bash\n# Install\nnpm i\n```\n\n## Install\n';
    assert.strictEqual(findHeadingLine(md, 'install'), 7);
  });

  it('keeps numbering of duplicate headings', () => {
    const md = '# Test\n\ntext\n\n# Test\n';
    assert.strictEqual(findHeadingLine(md, 'test-1'), 4);
  });

  it('returns undefined when no heading matches', () => {
    assert.strictEqual(findHeadingLine('# One\n', 'two'), undefined);
  });
});
