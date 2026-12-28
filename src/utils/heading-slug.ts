/**
 * Heading slug utilities for anchor/fragment navigation.
 *
 * Uses GithubSlugger to match the same slug algorithm used by
 * rehype-slug-shared for rendering heading IDs.
 */
import GithubSlugger from 'github-slugger';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { visit } from 'unist-util-visit';
import type { Nodes, Root } from 'mdast';

/**
 * Plain text of an mdast node, the same text the renderer slugs
 * (link and emphasis markers are dropped, images contribute nothing).
 */
function nodeText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode') {
    return node.value;
  }
  if (node.type === 'break') {
    return '';
  }
  return 'children' in node ? node.children.map(nodeText).join('') : '';
}

/**
 * Find the 0-based line number of a heading whose slug matches the given fragment.
 * Walks all headings in order with GithubSlugger so duplicate headings
 * (e.g., second "Test" → "test-1") are handled correctly.
 * Headings are read from the parsed document, so `#` lines inside fenced code
 * are skipped and inline markup (links, emphasis) is ignored like in the preview.
 *
 * @param markdown - Raw markdown source text
 * @param fragment - URL fragment (already decoded, e.g., "业务流程图" or "test-1")
 * @returns 0-based line number, or undefined if not found
 */
export function findHeadingLine(markdown: string, fragment: string): number | undefined {
  const slugger = new GithubSlugger();
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
  let found: number | undefined;
  visit(tree, 'heading', (node) => {
    const slug = slugger.slug(nodeText(node));
    if (found === undefined && slug === fragment && node.position) {
      found = node.position.start.line - 1;
    }
  });
  return found;
}
