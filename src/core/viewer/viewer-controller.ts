/**
 * ViewerController - Shared, platform-agnostic markdown rendering orchestration.
 * 
 * This version uses MarkdownDocument for block-ID based virtual DOM,
 * providing precise incremental updates without morphdom.
 */

import {
  AsyncTaskManager,
  extractHeadings,
  extractTitle,
  createMarkdownProcessor,
  sanitizeRenderedHtml,
  isFrontmatterBlock,
  parseFrontmatter,
  renderFrontmatterAsTable,
  renderFrontmatterAsRaw,
  normalizeMathBlocks,
  type HeadingInfo,
} from '../markdown-processor';
import { escapePipesInTableCodeSpans } from '../../utils/markdown-table-code';

import {
  MarkdownDocument,
  executeDOMCommands,
  type DOMCommand,
  type BlockMeta,
} from '../markdown-document';
import { hasHeadingBlocks } from '../markdown-block-splitter';
import { parseFootnotes } from '../footnote-model.ts';
import { applyFootnotes } from '../footnote-postprocessor.ts';
import {
  appendDefinitionsForBlock,
  collectLinkReferenceDefinitions,
  type LinkReferenceDefinitionMap,
} from '../link-reference-definitions.ts';

import GithubSlugger from 'github-slugger';
import { rewriteObsidianLinks } from '../../utils/obsidian-link-rewrite';
import type { PluginRenderer, TranslateFunction } from '../../types/index';
import type { Processor } from 'unified';

// Re-export HeadingInfo for backward compatibility
export type { HeadingInfo };

export type ViewerRenderResult = {
  title: string | null;
  headings: HeadingInfo[];
  taskManager: AsyncTaskManager;
};

/**
 * Frontmatter display mode
 */
export type FrontmatterDisplay = 'hide' | 'table' | 'raw';

/**
 * Table layout mode
 */
export type TableLayout = 'left' | 'center' | 'center-full-width';

export type RenderMarkdownOptions = {
  markdown: string;
  container: HTMLElement;
  renderer: PluginRenderer;
  translate: TranslateFunction;

  /**
   * Optional external task manager, useful for cancellation.
   * If not provided, a new AsyncTaskManager will be created.
   */
  taskManager?: AsyncTaskManager;

  /**
   * When true, container.innerHTML will be cleared before rendering.
   * Keep false if the caller wants to clear before applying theme to avoid flicker.
   */
  clearContainer?: boolean;

  /**
   * When true, use incremental DOM diffing instead of full re-render.
   * This preserves already-rendered plugin content when possible.
   * @deprecated Now always uses block-ID based incremental update
   */
  incrementalUpdate?: boolean;

  /** Called when headings are extracted (may be called multiple times during streaming) */
  onHeadings?: (headings: HeadingInfo[]) => void;

  /** Called once before rendering starts, based on split blocks, to predict TOC presence */
  onHeadingPresenceKnown?: (hasHeadings: boolean) => void;

  /** Called after each streaming chunk is committed to the DOM (may fire multiple times) */
  onChunkComplete?: () => void;

  /** Called when initial DOM streaming is complete (before async tasks) */
  onStreamingComplete?: () => void;

  /** Frontmatter display mode: 'hide', 'table', or 'raw' */
  frontmatterDisplay?: FrontmatterDisplay;
  
  /** Enable auto-merge of empty table cells */
  tableMergeEmpty?: boolean;

  /** Table layout: 'left', 'center', or 'center-full-width' */
  tableLayout?: TableLayout;
};

// Global document instance for incremental updates
let documentInstance: MarkdownDocument | null = null;

/**
 * Get or create the markdown document instance
 */
export function getDocument(): MarkdownDocument {
  if (!documentInstance) {
    documentInstance = new MarkdownDocument();
  }
  return documentInstance;
}

/**
 * Reset the document instance (call when switching files)
 */
export function resetDocument(): void {
  documentInstance = null;
}

/**
 * Clear HTML cache (for backward compatibility)
 * @deprecated Use resetDocument() instead
 */
export function clearHtmlCache(): void {
  resetDocument();
}

/**
 * Sync block HTML from DOM after async rendering completes.
 * Called when a placeholder is replaced with rendered content.
 * This ensures the in-memory cache matches the actual DOM state.
 * 
 * @param placeholderId - The ID of the placeholder element that was replaced
 */
export function syncBlockHtmlFromDOM(placeholderId: string): void {
  if (!documentInstance) return;
  
  // Find the rendered element (placeholder has been replaced, so we search by traversing)
  // The element might be inside a block container with data-block-id
  const allBlocks = document.querySelectorAll<HTMLElement>('[data-block-id]');
  
  for (const blockEl of Array.from(allBlocks)) {
    const blockId = blockEl.getAttribute('data-block-id');
    if (!blockId) continue;
    
    // Check if this block contains any element that was the placeholder
    // After replacement, we can check for data-plugin-rendered="true" 
    // or simply update based on the block having async content
    const hasRenderedContent = blockEl.querySelector('[data-plugin-rendered="true"]');
    
    if (hasRenderedContent) {
      // Update the in-memory HTML cache with current DOM state
      documentInstance.setBlockHtmlById(blockId, blockEl.innerHTML);
    }
  }
}

/**
 * Main render function using MarkdownDocument architecture
 */
export async function renderMarkdownDocument(options: RenderMarkdownOptions): Promise<ViewerRenderResult> {
  const {
    markdown,
    container,
    renderer,
    translate,
    taskManager: providedTaskManager,
    clearContainer = true,
    onHeadings,
    onHeadingPresenceKnown,
    onChunkComplete,
    onStreamingComplete,
    frontmatterDisplay = 'hide',
    tableMergeEmpty = false,
    tableLayout = 'center',
  } = options;

  const taskManager = providedTaskManager ?? new AsyncTaskManager(translate);
  const normalizedMarkdown = rewriteObsidianLinks(markdown);
  const footnotes = parseFootnotes(normalizedMarkdown);
  const renderMarkdown = footnotes.bodyMarkdown;

  // CommonMark reference links/images resolve while a block is parsed, so a
  // definition living in another block is invisible to the block that uses it
  // (issue #136). Collect them document-wide and hand each block the ones it
  // needs; footnote definitions were already extracted above, so they cannot
  // be mistaken for link definitions here.
  const linkDefinitions = collectLinkReferenceDefinitions(renderMarkdown);

  // Check if this is a fresh render
  const isFirstRender = container.childNodes.length === 0 || clearContainer;
  
  if (isFirstRender && clearContainer) {
    // Reset document for fresh render
    resetDocument();
    container.innerHTML = '';
  }
  
  // Get or create document
  const doc = getDocument();

  // Incremental DOM commands are computed against the block list currently
  // held by `doc`, so verify the container still mirrors that pre-update list
  // BEFORE `doc.update()` replaces it with the new document. A render that was
  // aborted mid-way (because a newer render superseded it) can leave the
  // container with a PARTIAL set of blocks — or with ONLY the footnote section
  // appended — so the diff commands (computed against the full block list)
  // would silently no-op and the body would never be rebuilt: the page ends up
  // showing nothing but the footnote section. Detect that mismatch and fall
  // back to a full rebuild.
  const containerMatchesCurrentDocument = !isFirstRender && (() => {
    const expected = doc.getBlocks();
    const present = container.querySelectorAll<HTMLElement>(':scope > .md-block:not(.md-footnotes-container)');
    if (present.length !== expected.length) return false;
    return expected.every((block, index) =>
      present[index]?.getAttribute('data-block-id') === block.id
    );
  })();

  // Update document and get DOM commands. The hash a block is diffed by
  // includes the definitions it references, so editing `[label]: url` rebuilds
  // exactly the blocks that use that label — their own text never changes.
  const updateResult = doc.update(renderMarkdown, {
    blockHashInput: (content) => appendDefinitionsForBlock(content, linkDefinitions),
  });
  onHeadingPresenceKnown?.(hasHeadingBlocks(doc.getBlocks()));
  
  // Create shared slugger for unique heading IDs across blocks
  const slugger = new GithubSlugger();
  const processor = createMarkdownProcessor(renderer, taskManager, translate, { tableMergeEmpty, slugger });

  if (isFirstRender) {
    // First render: render all blocks with streaming (slugger accumulates state)
    await renderAllBlocksStreaming(doc, processor, container, taskManager, frontmatterDisplay, linkDefinitions, onHeadings, onChunkComplete);
  } else if (!containerMatchesCurrentDocument) {
    // The DOM no longer mirrors the pre-update document (partial blocks or a
    // stale footnote section left behind by an aborted render). A diff would
    // be wrong — rebuild the body from scratch.
    container.innerHTML = '';
    await renderAllBlocksStreaming(doc, processor, container, taskManager, frontmatterDisplay, linkDefinitions, onHeadings, onChunkComplete);
  } else {
    // Incremental update: apply DOM commands
    await applyIncrementalUpdate(doc, processor, container, updateResult.commands, taskManager, frontmatterDisplay, linkDefinitions);
    if (!taskManager.isAborted()) {
      // Normalize heading IDs after incremental DOM changes to ensure
      // uniqueness. Skip when aborted — the container may already belong to a
      // newer render; re-slugging its headings here would be stale DOM writes.
      normalizeHeadingIds(container);
    }
  }

  // The render may have been aborted mid-stream by a newer render, which now
  // owns the container. Appending our footnote section (or any other DOM
  // change) here would inject stale content into the new render's page — the
  // visible symptom is a body that never appears, with ONLY footnotes shown.
  if (taskManager.isAborted()) {
    return {
      title: extractTitle(markdown),
      headings: extractHeadings(container),
      taskManager,
    };
  }

  await applyFootnotes(container, footnotes, processor, linkDefinitions);

  // Notify streaming complete
  onStreamingComplete?.();

  // Update headings (final)
  const headings = extractHeadings(container);
  onHeadings?.(headings);

  // Async tasks (diagrams, etc.) are NOT processed here.
  // Caller should call taskManager.processAll() after this function returns.
  // This allows the caller to set scroll position before async tasks modify DOM.

  return {
    title: extractTitle(renderMarkdown),
    headings,
    taskManager,
  };
}

/**
 * Configuration for chunked streaming
 */
const INITIAL_CHUNK_SIZE = 50; // Lines for first chunk
const CHUNK_GROWTH_FACTOR = 2; // Double chunk size each time

/**
 * Render all blocks for initial render with streaming (chunked)
 */
async function renderAllBlocksStreaming(
  doc: MarkdownDocument,
  processor: Processor,
  container: HTMLElement,
  taskManager: AsyncTaskManager,
  frontmatterDisplay: FrontmatterDisplay,
  linkDefinitions: LinkReferenceDefinitionMap,
  onHeadings?: (headings: HeadingInfo[]) => void,
  onChunkComplete?: () => void
): Promise<void> {
  const blocks = doc.getBlocks();
  
  let currentLineCount = 0;
  let targetChunkSize = INITIAL_CHUNK_SIZE;
  let chunkStartIndex = 0;
  
  for (let i = 0; i < blocks.length; i++) {
    if (taskManager.isAborted()) return;
    
    const block = blocks[i];
    
    // Handle frontmatter block specially
    if (isFrontmatterBlock(block.content, block.startLine)) {
      let html = '';
      if (frontmatterDisplay === 'table') {
        const data = parseFrontmatter(block.content);
        html = renderFrontmatterAsTable(data);
      } else if (frontmatterDisplay === 'raw') {
        html = renderFrontmatterAsRaw(block.content);
      }
      // For 'hide' mode, skip this block entirely
      if (!html) {
        continue;
      }
      doc.setBlockHtml(i, html);
      
      // Create and append DOM element
      const div = document.createElement('div');
      div.className = 'md-block';
      div.innerHTML = html;
      setBlockAttributes(div, block);
      container.appendChild(div);
      
      currentLineCount += block.lineCount;
      continue;
    }
    
    // Render block content
    const html = await renderBlockContent(
      block.content,
      processor,
      taskManager,
      block.startLine,
      linkDefinitions
    );
    // The render may have been aborted while this block was processing (a
    // newer render is now filling the container). Do not append this stale
    // block into the new render's DOM.
    if (taskManager.isAborted()) return;
    doc.setBlockHtml(i, html);
    
    // Create and append DOM element
    const div = document.createElement('div');
    div.className = 'md-block';
    div.innerHTML = html;
    setBlockAttributes(div, block);
    container.appendChild(div);
    
    currentLineCount += block.lineCount;
    
    // Check if chunk complete
    if (currentLineCount >= targetChunkSize || i === blocks.length - 1) {
      // Yield to allow UI update
      await yieldToMain();
      
      // Update headings progressively
      if (onHeadings) {
        const headings = extractHeadings(container);
        onHeadings(headings);
      }

      // Notify chunk complete so caller can attempt scroll to target line
      onChunkComplete?.();

      // Prepare next chunk
      currentLineCount = 0;
      targetChunkSize *= CHUNK_GROWTH_FACTOR;
      chunkStartIndex = i + 1;
    }
  }
}

/**
 * Apply incremental update using DOM commands
 */
async function applyIncrementalUpdate(
  doc: MarkdownDocument,
  processor: Processor,
  container: HTMLElement,
  commands: DOMCommand[],
  taskManager: AsyncTaskManager,
  frontmatterDisplay: FrontmatterDisplay,
  linkDefinitions: LinkReferenceDefinitionMap
): Promise<void> {
  // First, render HTML for all blocks that need it
  for (const cmd of commands) {
    if (taskManager.isAborted()) return;
    
    if (cmd.type === 'append' || cmd.type === 'insertBefore') {
      const block = doc.getBlockById(cmd.blockId);
      if (block && !block.html) {
        // Handle frontmatter block specially
        if (isFrontmatterBlock(block.content, block.startLine)) {
          let html = '';
          if (frontmatterDisplay === 'table') {
            const data = parseFrontmatter(block.content);
            html = renderFrontmatterAsTable(data);
          } else if (frontmatterDisplay === 'raw') {
            html = renderFrontmatterAsRaw(block.content);
          }
          // For 'hide' mode, skip this block
          if (!html) {
            cmd.type = 'remove' as any; // Convert to remove command to skip
            continue;
          }
          doc.setBlockHtmlById(cmd.blockId, html);
          cmd.html = html;
        } else {
          const html = await renderBlockContent(block.content, processor, taskManager, block.startLine, linkDefinitions);
          doc.setBlockHtmlById(cmd.blockId, html);
          cmd.html = html;
        }
      } else if (block?.html) {
        cmd.html = block.html;
      }
    } else if (cmd.type === 'replace') {
      const block = doc.getBlockById(cmd.blockId);
      if (block) {
        // Handle frontmatter block specially
        if (isFrontmatterBlock(block.content, block.startLine)) {
          let html = '';
          if (frontmatterDisplay === 'table') {
            const data = parseFrontmatter(block.content);
            html = renderFrontmatterAsTable(data);
          } else if (frontmatterDisplay === 'raw') {
            html = renderFrontmatterAsRaw(block.content);
          }
          doc.setBlockHtmlById(cmd.blockId, html);
          cmd.html = html;
        } else {
          const html = await renderBlockContent(block.content, processor, taskManager, block.startLine, linkDefinitions);
          doc.setBlockHtmlById(cmd.blockId, html);
          cmd.html = html;
        }
      }
    }
  }
  
  // Execute DOM commands
  executeDOMCommands(container, commands, document);
}

/**
 * Normalize heading IDs in the container to ensure uniqueness.
 * Uses a fresh GithubSlugger to reassign IDs to all headings in DOM order.
 * Called after incremental updates where only some blocks are re-rendered.
 */
function normalizeHeadingIds(container: HTMLElement): void {
  const slugger = new GithubSlugger();
  const headings = container.querySelectorAll('h1, h2, h3, h4, h5, h6');
  headings.forEach((heading) => {
    const text = heading.textContent || '';
    heading.id = slugger.slug(text);
  });
}

/**
 * Render a single block's content to HTML
 * @param content - Block content (parsed independently, remark positions restart at line 1)
 * @param processor - Markdown processor
 * @param taskManager - Task manager to carry the block's document-level start line
 * @param blockStartLine - 0-based document line where the block begins
 * @param linkDefinitions - Document-wide `[label]: url` definitions; the ones
 *   this block references are appended to its parse buffer so references
 *   resolve even though the definition lives in another block (issue #136)
 */
async function renderBlockContent(
  content: string,
  processor: Processor,
  taskManager: AsyncTaskManager,
  blockStartLine: number,
  linkDefinitions: LinkReferenceDefinitionMap
): Promise<string> {
  // Block contents are parsed on their own, so remark node positions are
  // block-relative; the task manager offsets them so error reports can name
  // the real document line.
  taskManager.setBlockStartLine(blockStartLine);
  const withDefinitions = appendDefinitionsForBlock(content, linkDefinitions);
  const normalizedContent = escapePipesInTableCodeSpans(normalizeMathBlocks(withDefinitions));
  const file = await processor.process(normalizedContent);
  let html = String(file);
  html = sanitizeRenderedHtml(html);
  return html;
}

/**
 * Set block attributes on a DOM element
 */
function setBlockAttributes(el: HTMLElement, block: BlockMeta): void {
  el.setAttribute('data-block-id', block.id);
  el.setAttribute('data-block-hash', block.hash);
  el.setAttribute('data-line', String(block.startLine));
  if (block.lineCount > 0) {
    el.setAttribute('data-line-count', String(block.lineCount));
  }
  // Add code-line class for scroll sync compatibility
  el.classList.add('code-line');
}

/**
 * Yield to main thread to keep UI responsive
 */
function yieldToMain(): Promise<void> {
  return new Promise(resolve => {
    if (typeof requestAnimationFrame !== 'undefined') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/**
 * Find block element by ID
 */
export function findBlockElement(container: HTMLElement, blockId: string): HTMLElement | null {
  return container.querySelector(`[data-block-id="${blockId}"]`);
}

/**
 * Get all block elements in order
 */
export function getBlockElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('.md-block'));
}

/**
 * Check if incremental update is possible (for backward compatibility)
 * @deprecated Always returns true now since we use block-ID based updates
 */
export function canIncrementalUpdate(container: HTMLElement): boolean {
  return container.childNodes.length > 0;
}
