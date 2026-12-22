// DOCX Exporter for Markdown Viewer Extension
// Converts Markdown AST to DOCX format using docx library

import {
  Document,
  Packer,
  Paragraph,
  FileChild,
  TextRun,
  HeadingLevel,
  AlignmentType,
  ImageRun,
  BorderStyle,
  convertInchesToTwip,
  TableOfContents,
} from 'docx';
import type {
  ParagraphChild,
  IStylesOptions,
  IBaseParagraphStyleOptions,
  IDocumentDefaultsOptions,
  IParagraphStylePropertiesOptions,
} from 'docx';
import { mathJaxReady, convertLatex2Math } from './docx-math-converter';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkInlineHtml from '../plugins/remark-inline-html';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkGemoji from 'remark-gemoji';
import remarkGithubAlerts from '../plugins/remark-github-alerts';
import { buildDocxFootnoteMarkdown } from '../core/footnote-model.ts';
import { visit } from 'unist-util-visit';
import { loadThemeForDOCX } from './theme-to-docx';
import { rewriteObsidianLinks } from '../utils/obsidian-link-rewrite';
import type { FrontmatterDisplay } from '../ui/popup/settings-tab';
import themeManager from '../utils/theme-manager';
import { escapePipesInTableCodeSpans } from '../utils/markdown-table-code';
import { getPluginForNode, convertNodeToDOCX } from '../plugins/index';
import type { PluginRenderer } from '../types/plugin';
import type { DocumentService } from '../types/platform';
import { normalizeSetting, DEFAULT_SETTINGS } from '../config/settings.generated';
import type {
  DOCXThemeStyles,
  DOCXNamedParagraphStyle,
  LinkDefinition,
  ImageBufferResult,
  DOCXASTNode,
  DOCXListNode,
  DOCXBlockquoteNode,
  DOCXTableNode,
  DOCXProgressCallback,
  DOCXExportResult,
  EmojiStyle,
} from '../types/docx';

// Import refactored modules
import { createCodeHighlighter, type CodeHighlighter } from './docx-code-highlighter';
import { downloadBlob } from './docx-download';
import { createTableConverter, type TableConverter } from './docx-table-converter';
import { createBlockquoteConverter, type BlockquoteConverter } from './docx-blockquote-converter';
import { createListConverter, createNumberingLevels, createBulletNumberingLevels, type ListConverter } from './docx-list-converter';
import { createInlineConverter, type InlineConverter, type InlineNode } from './docx-inline-converter';
import { ResourceEmbedder } from './resource-embedder';

// Re-export for external use
export { convertPluginResultToDOCX, withBlockImageAlignment } from './docx-image-utils';

/**
 * Progress budget for a DOCX export, in percent.
 *
 * Conversion is the phase with real progress to report (each diagram render
 * and each image fetch completion is one step), and it is where the wall time
 * goes, so it owns almost the whole bar. Packing is opaque — `Packer.toBlob`
 * reports nothing — so its slice is estimated from the render time. The final
 * download reports real upload progress.
 */
const PROGRESS = {
  /** Bar enters the conversion phase here (parse and theme happen below it). */
  conversionStart: 2,
  conversionEnd: 88,
  packEnd: 98,
  uploadEnd: 100,
} as const;

/** How often the conversion creep refreshes the bar. */
const PROGRESS_TICK_MS = 250;

/**
 * How long conversion may go without a real report before the creep starts.
 *
 * Resource steps arrive every time a diagram render or an image fetch finishes;
 * the creep is only there for the gap when one of them takes a long time (a
 * slow host, a stalled image), so it must not race ahead of real progress.
 */
const PROGRESS_IDLE_GRACE_MS = 2000;

/**
 * Slowest creep step per tick (0.2%/s), used once the bar nears the phase end.
 * The base rate is ~0.8%/s while there is room: the creep exists so a stalled
 * resource never looks like a dead button, not to replace real progress.
 */
const PROGRESS_CREEP_STEP = 0.05;

/**
 * DOCX helpers for plugins
 */
interface DOCXHelpers {
  [key: string]: unknown;
  Paragraph: typeof Paragraph;
  TextRun: typeof TextRun;
  ImageRun: typeof ImageRun;
  AlignmentType: typeof AlignmentType;
  convertInchesToTwip: typeof convertInchesToTwip;
  themeStyles: DOCXThemeStyles | null;
  diagramLayout: 'left' | 'center';
}

/**
 * Main class for exporting Markdown to DOCX
 */
class DocxExporter {
  private renderer: PluginRenderer | null;
  private imageCache: Map<string, ImageBufferResult> = new Map();
  private listInstanceCounter = 0;
  private mathJaxInitialized = false;
  private baseUrl: string | null = null;
  private themeStyles: DOCXThemeStyles | null = null;
  private codeHighlighter: CodeHighlighter | null = null;
  private linkDefinitions: Map<string, LinkDefinition> = new Map();
  private progressCallback: DOCXProgressCallback | null = null;
  private totalResources = 0;
  private processedResources = 0;
  /** Last published percentage (integer); progress never goes back. */
  private progressPercent = 0;
  /** Unrounded progress, so sub-percent creep steps can accumulate. */
  private progressValue = 0;
  private totalBlocks = 0;
  private processedBlocks = 0;
  /** When the last real (counts-based) progress report arrived. */
  private lastProgressReportAt = 0;
  /** Nudges the bar while a slow block (image, diagram) is being converted. */
  private conversionCreepTimer: ReturnType<typeof setInterval> | null = null;
  private resourceEmbedder: ResourceEmbedder;

  private docxHrDisplay: 'pageBreak' | 'line' | 'hide' = 'hide';
  private docxEmojiStyle: EmojiStyle = 'windows';
  private frontmatterDisplay: FrontmatterDisplay = 'hide';
  private tableMergeEmpty = true;  // Default: enabled
  private tableLayout: 'left' | 'center' | 'center-full-width' = 'center';  // Default: center
  private imageLayout: 'left' | 'center' = DEFAULT_SETTINGS.imageLayout;
  private diagramLayout: 'left' | 'center' = 'center';
  private firstLineIndent = 0;  // Default: no indent (0-4 characters)
  
  // Converters (initialized in exportToDocx)
  private tableConverter: TableConverter | null = null;
  private blockquoteConverter: BlockquoteConverter | null = null;
  private listConverter: ListConverter | null = null;
  private inlineConverter: InlineConverter | null = null;

  constructor(renderer: PluginRenderer | null = null) {
    this.renderer = renderer;
    this.resourceEmbedder = new ResourceEmbedder();
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url;
    // Update DocumentService with document path
    const doc = this.getDocumentService();
    if (doc) {
      // Extract file path from file:// URL
      const filePath = url.startsWith('file://') ? url.replace('file://', '') : url;
      doc.setDocumentPath(filePath);
      this.resourceEmbedder.setDocumentService(doc);
    }
  }

  /**
   * Get DocumentService from platform
   */
  private getDocumentService(): DocumentService | undefined {
    return (globalThis.platform as { document?: DocumentService } | undefined)?.document;
  }

  async initializeMathJax(): Promise<void> {
    if (!this.mathJaxInitialized) {
      await mathJaxReady();
      this.mathJaxInitialized = true;
    }
  }

  /**
   * The list grid in twips, shared by the numbering definitions and the
   * task-item indents so a task list sits on the same grid as a bullet list:
   * the per-level step is 2em of the body font (mirroring the web preview's
   * `ul/ol { padding-left: 2em }`), and when the body uses a first-line indent
   * the whole list block shifts right by the same amount — the step stays
   * constant.
   */
  private listGeometry(): { indentStepTwips: number; blockOffsetTwips: number } {
    const bodySizePt = this.themeStyles!.default.run.size / 2;
    const indentStepTwips = Math.round(2 * bodySizePt * 20);
    const blockOffsetTwips =
      this.themeStyles?.firstLineIndentEnabled && this.firstLineIndent > 0
        ? Math.round(this.firstLineIndent * bodySizePt * 20)
        : 0;
    return { indentStepTwips, blockOffsetTwips };
  }

  /**
   * Initialize all converters with current context
   */
  private initializeConverters(): void {
    if (!this.themeStyles) return;

    const rendererAdapter = this.renderer
      ? {
          render: async (
            type: string,
            content: string
          ): Promise<{ base64: string; width: number; height: number; format: string }> => {
            const result = await this.renderer!.render(type, content);
            if (!result) {
              throw new Error('Renderer returned empty result');
            }
            const { base64, width, height, format } = result;

            if (typeof base64 !== 'string' || base64.length === 0) {
              throw new Error('Renderer returned empty base64');
            }
            if (typeof width !== 'number' || typeof height !== 'number') {
              throw new Error('Renderer returned invalid dimensions');
            }
            if (typeof format !== 'string' || format.length === 0) {
              throw new Error('Renderer returned empty format');
            }

            return { base64, width, height, format };
          },
        }
      : null;

    // Create inline converter first (used by others)
    this.inlineConverter = createInlineConverter({
      themeStyles: this.themeStyles,
      fetchImageAsBuffer: (url: string) => this.fetchImageAsBuffer(url),
      reportResourceProgress: () => this.reportResourceProgress(),
      linkDefinitions: this.linkDefinitions,
      renderer: rendererAdapter,
      emojiStyle: this.docxEmojiStyle,
      linkColor: this.themeStyles.linkColor,
      imageLayout: this.imageLayout,
      diagramLayout: this.diagramLayout,
    });

    // Create other converters
    this.tableConverter = createTableConverter({
      themeStyles: this.themeStyles,
      convertInlineNodes: (nodes, style) => this.inlineConverter!.convertInlineNodes(nodes, style),
      mergeEmptyCells: this.tableMergeEmpty,
      tableLayout: this.tableLayout,
    });

    this.blockquoteConverter = createBlockquoteConverter({
      themeStyles: this.themeStyles,
      convertInlineNodes: (nodes, style) => this.inlineConverter!.convertInlineNodes(nodes, style)
    });

    // Set up the child node converter for blockquote (allows blockquotes to contain any content)
    // Pass blockquoteNestLevel to child nodes for proper right margin compensation
    this.blockquoteConverter.setConvertChildNode((node, blockquoteNestLevel) => this.convertNode(node, {}, 0, blockquoteNestLevel));

    this.listConverter = createListConverter({
      convertInlineNodes: (nodes, style) => this.inlineConverter!.convertInlineNodes(nodes, style),
      incrementListInstanceCounter: () => this.listInstanceCounter++,
      taskList: {
        ...this.listGeometry(),
        checkedColor: this.themeStyles.linkColor,
        textColor: this.themeStyles.textColor,
        pageBackground: this.themeStyles.pageBackground ?? 'FFFFFF',
      },
    });

    // Set up the child node converter for list (allows lists to contain blockquotes and other content)
    this.listConverter.setConvertChildNode((node, listLevel) => this.convertNode(node, {}, listLevel));
  }

  async exportToDocx(
    markdown: string,
    filename = 'document.docx',
    onProgress: DOCXProgressCallback | null = null
  ): Promise<DOCXExportResult> {
    try {
      // Platforms that cannot read local files may need the user's help before
      // the first image is embedded (see PlatformAPI.prepareLocalResourceAccess).
      // Running here keeps the export menu's user gesture valid for the picker.
      const proceed = await globalThis.platform?.prepareLocalResourceAccess?.();
      if (proceed === false) {
        // Dismissing the platform's prompt cancels the export; the flows treat
        // this message as a silent user cancellation.
        throw new Error('Download cancelled by user');
      }

      this.setBaseUrl(window.location.href);

      // Load export-related settings via platform.settings service
      try {
        const settings = globalThis.platform?.settings;
        if (settings) {
          const [hrDisplay, emojiStyle, frontmatterDisplay, tableMergeEmpty, tableLayout, imageLayout, diagramLayout, firstLineIndent] = await Promise.all([
            settings.get('docxHrDisplay'),
            settings.get('docxEmojiStyle'),
            settings.get('frontmatterDisplay'),
            settings.get('tableMergeEmpty'),
            settings.get('tableLayout'),
            settings.get('imageLayout'),
            settings.get('diagramLayout'),
            settings.get('firstLineIndent'),
          ]);
          this.docxHrDisplay = normalizeSetting('docxHrDisplay', hrDisplay);
          this.docxEmojiStyle = normalizeSetting('docxEmojiStyle', emojiStyle);
          this.frontmatterDisplay = normalizeSetting('frontmatterDisplay', frontmatterDisplay);
          this.tableMergeEmpty = normalizeSetting('tableMergeEmpty', tableMergeEmpty);
          this.tableLayout = normalizeSetting('tableLayout', tableLayout);
          this.imageLayout = normalizeSetting('imageLayout', imageLayout);
          this.diagramLayout = normalizeSetting('diagramLayout', diagramLayout);
          this.firstLineIndent = typeof firstLineIndent === 'number' ? firstLineIndent : 0;
        } else {
          this.docxHrDisplay = DEFAULT_SETTINGS.docxHrDisplay;
          this.frontmatterDisplay = DEFAULT_SETTINGS.frontmatterDisplay;
          this.tableMergeEmpty = DEFAULT_SETTINGS.tableMergeEmpty;
          this.tableLayout = DEFAULT_SETTINGS.tableLayout;
          this.imageLayout = DEFAULT_SETTINGS.imageLayout;
          this.diagramLayout = DEFAULT_SETTINGS.diagramLayout;
        }
      } catch {
        this.docxHrDisplay = DEFAULT_SETTINGS.docxHrDisplay;
        this.frontmatterDisplay = DEFAULT_SETTINGS.frontmatterDisplay;
        this.tableMergeEmpty = DEFAULT_SETTINGS.tableMergeEmpty;
        this.tableLayout = DEFAULT_SETTINGS.tableLayout;
        this.imageLayout = DEFAULT_SETTINGS.imageLayout;
        this.diagramLayout = DEFAULT_SETTINGS.diagramLayout;
      }

      const selectedThemeId = await themeManager.loadSelectedTheme();
      this.themeStyles = await loadThemeForDOCX(selectedThemeId);
      if (!this.themeStyles) {
        throw new Error('Failed to load DOCX theme');
      }
      this.codeHighlighter = createCodeHighlighter(this.themeStyles);

      this.progressCallback = onProgress;
      this.totalResources = 0;
      this.processedResources = 0;
      this.totalBlocks = 0;
      this.processedBlocks = 0;
      this.progressPercent = 0;
      this.progressValue = 0;

      await this.initializeMathJax();

      const ast = this.parseMarkdown(markdown);
      this.totalResources = this.countResources(ast);
      this.totalBlocks = ast.children?.length ?? 0;

      // Report initial progress (0%).
      // Progress is split: conversion (real: one step per diagram/image), packing
      // (estimated from the render time, because the packer reports nothing) and
      // the download (real upload progress).
      if (onProgress) {
        onProgress(0, 100);
      }

      // Initialize converters after theme is loaded
      this.initializeConverters();

      const tRenderStart = performance.now();
      this.startConversionCreep();
      const docChildren = await this.convertAstToDocx(ast);
      this.stopConversionCreep();
      this.reportPercent(PROGRESS.conversionEnd);
      const renderTime = performance.now() - tRenderStart;

      const paragraphStyles = Object.values(this.themeStyles.paragraphStyles).map((style) => ({
        id: style.id,
        ...this.toParagraphStyle(style),
      }));

      const styles: IStylesOptions = {
        default: {
          document: this.toDocumentDefaults(this.themeStyles.default),
        },
        paragraphStyles,
      };

      const { indentStepTwips, blockOffsetTwips } = this.listGeometry();

      const doc = new Document({
        creator: 'Markdown Viewer Extension',
        lastModifiedBy: 'Markdown Viewer Extension',
        ...(this.themeStyles?.pageBackground
          ? { background: { color: this.themeStyles.pageBackground } }
          : {}),
        numbering: {
          config: [
            {
              reference: 'default-ordered-list',
              levels: createNumberingLevels(indentStepTwips, blockOffsetTwips),
            },
            {
              reference: 'default-bullet-list',
              levels: createBulletNumberingLevels(indentStepTwips, blockOffsetTwips),
            },
            // Blockquote-internal lists do not follow the body first-line indent
            {
              reference: 'blockquote-ordered-list',
              levels: createNumberingLevels(indentStepTwips),
            },
            {
              reference: 'blockquote-bullet-list',
              levels: createBulletNumberingLevels(indentStepTwips),
            },
          ],
        },
        styles,
        sections: [
          {
            properties: {
              page: {
                margin: {
                  top: convertInchesToTwip(1),
                  right: convertInchesToTwip(1),
                  bottom: convertInchesToTwip(1),
                  left: convertInchesToTwip(1),
                },
              },
            },
            children: docChildren,
          },
        ],
      });

      // Phase 2: Packing DOCX (88-98%)
      // Estimate toBlob time based on render time (empirically ~1.8x)
      const estimatedToBlobTime = renderTime * 1.8;
      const t0 = performance.now();

      // Simulate progress with a timer, stopping one step short of the phase
      // end so the real completion call below is always the one that closes it.
      const progressInterval = this.progressCallback ? setInterval(() => {
        const elapsed = performance.now() - t0;
        const expectedProgress = Math.min(
          PROGRESS.packEnd - 1,
          PROGRESS.conversionEnd + (elapsed / Math.max(1, estimatedToBlobTime)) * (PROGRESS.packEnd - 1 - PROGRESS.conversionEnd),
        );
        this.reportPercent(expectedProgress);
      }, 100) : null;

      const blob = await Packer.toBlob(doc);

      // Clear timer and jump to actual position
      if (progressInterval) {
        clearInterval(progressInterval);
      }
      this.reportPercent(PROGRESS.packEnd);

      // Phase 3: Upload/download (92-100%)
      await downloadBlob(blob, filename, this.progressCallback
        ? (uploaded: number, total: number) => {
            // Map upload progress to the last slice of the bar
            const uploadProgress = total > 0 ? (uploaded / total) : 1;
            this.reportPercent(PROGRESS.packEnd + uploadProgress * (PROGRESS.uploadEnd - PROGRESS.packEnd));
          }
        : undefined
      );

      return { success: true };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      const errStack = error instanceof Error ? error.stack : '';
      this.imageCache.clear();
      // A cancelled export is not a failure: let the flow report it silently
      // instead of logging it as an error.
      if (errMsg === 'Download cancelled by user') {
        throw error;
      }
      console.error('DOCX export error:', errMsg, errStack);
      return { success: false, error: errMsg };
    } finally {
      this.stopConversionCreep();
      this.progressCallback = null;
      this.totalResources = 0;
      this.processedResources = 0;
      this.totalBlocks = 0;
      this.processedBlocks = 0;
    }
  }

  private countResources(ast: DOCXASTNode): number {
    let count = 0;
    const countNode = (node: DOCXASTNode): void => {
      // One count per progress event. An `image` is reported by the inline
      // converter (including SVG, which it rasterises itself via the
      // renderer), so it must NOT also be counted through `getPluginForNode`:
      // a `.svg` image matches the SVG plugin, and counting it twice made the
      // denominator larger than the number of reports — the bar then stopped
      // at a fraction of the conversion phase and jumped to the end.
      // `imageReference` becomes an embedded image too (the definition URL is
      // resolved by the inline converter), so it counts the same way.
      if (node.type === 'image' || node.type === 'imageReference') {
        count++;
      } else if (getPluginForNode(node)) {
        // Diagrams, charts and HTML blocks are converted by their plugin and
        // report one step when that conversion finishes.
        count++;
      }
      if (node.children) node.children.forEach(countNode);
    };
    if (ast.children) ast.children.forEach(countNode);
    return count;
  }

  private reportResourceProgress(): void {
    this.processedResources++;
    this.reportConversionProgress();
  }

  /**
   * Publish a monotonic percentage (0-100).
   *
   * The callback contract is `(percent, 100)` — the same shape the toolbar and
   * the export flows use to drive their progress UI.
   */
  private reportPercent(percent: number): void {
    if (!this.progressCallback) return;
    this.progressValue = Math.max(this.progressValue, Math.min(100, percent));
    const rounded = Math.round(this.progressValue);
    if (rounded <= this.progressPercent) return;
    this.progressPercent = rounded;
    this.progressCallback(rounded, 100);
  }

  /**
   * Conversion progress (until the DOCX tree is assembled).
   *
   * Resources are the accurate denominator and the historical signal: every
   * diagram render and every image fetch reports exactly one step, so the bar
   * advances in proportion to real work. Only a document with no resources at
   * all falls back to counting converted top-level blocks — without it, a pure
   * text export had no progress to show until packing.
   */
  private reportConversionProgress(): void {
    this.lastProgressReportAt = performance.now();
    const share = this.totalResources > 0
      ? this.processedResources / this.totalResources
      : (this.totalBlocks > 0 ? this.processedBlocks / this.totalBlocks : 0);
    this.reportPercent(
      PROGRESS.conversionStart + Math.min(1, share) * (PROGRESS.conversionEnd - PROGRESS.conversionStart),
    );
  }

  /**
   * Keep the ring moving during a long block (a stalled image, a diagram
   * render) instead of freezing until that block finishes.
   *
   * It stays out of the way while real reports keep arriving (resource steps
   * are accurate and must not be pre-empted) and only starts after a grace
   * period. The step shrinks as it approaches the phase end, so it can never
   * claim that conversion finished; when the real report for that resource
   * lands, the bar jumps to the true value.
   */
  private startConversionCreep(): void {
    this.stopConversionCreep();
    if (!this.progressCallback) return;

    this.lastProgressReportAt = performance.now();
    const cap = PROGRESS.conversionEnd - 1;
    this.conversionCreepTimer = setInterval(() => {
      if (performance.now() - this.lastProgressReportAt < PROGRESS_IDLE_GRACE_MS) {
        return;
      }
      const remaining = cap - this.progressValue;
      if (remaining <= 0) return;
      // ~0.8%/s while there is room, tapering to the floor near the cap.
      const step = Math.max(PROGRESS_CREEP_STEP, remaining * 0.0025);
      this.reportPercent(Math.min(cap, this.progressValue + step));
    }, PROGRESS_TICK_MS);
  }

  private stopConversionCreep(): void {
    if (this.conversionCreepTimer) {
      clearInterval(this.conversionCreepTimer);
      this.conversionCreepTimer = null;
    }
  }

  /**
   * Extract frontmatter from markdown text
   * @returns Tuple of [frontmatter content or null, markdown without frontmatter]
   */
  private extractFrontmatter(markdown: string): [string | null, string] {
    const lines = markdown.split('\n');
    if (lines.length < 2 || lines[0].trim() !== '---') {
      return [null, markdown];
    }

    // Find closing ---
    let endIndex = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') {
        endIndex = i;
        break;
      }
    }

    if (endIndex === -1) {
      return [null, markdown];
    }

    // Extract frontmatter content (without --- delimiters)
    const frontmatterLines = lines.slice(1, endIndex);
    const frontmatterContent = frontmatterLines.join('\n');
    
    // Return markdown without frontmatter
    const remainingMarkdown = lines.slice(endIndex + 1).join('\n');
    return [frontmatterContent, remainingMarkdown];
  }

  /**
   * Parse frontmatter YAML content (simple key: value parsing)
   */
  private parseFrontmatterData(content: string): Record<string, string> {
    const lines = content.split('\n');
    const result: Record<string, string> = {};
    
    for (const line of lines) {
      const colonIndex = line.indexOf(':');
      if (colonIndex > 0) {
        const key = line.substring(0, colonIndex).trim();
        const value = line.substring(colonIndex + 1).trim();
        if (key) {
          result[key] = value;
        }
      }
    }
    
    return result;
  }

  // Store frontmatter for later use
  private frontmatterContent: string | null = null;

  private parseMarkdown(markdown: string): DOCXASTNode {
    // Extract frontmatter if present
    const [frontmatter, cleanMarkdown] = this.extractFrontmatter(markdown);
    this.frontmatterContent = frontmatter;
    const normalizedMarkdown = rewriteObsidianLinks(cleanMarkdown);
    const footnoteAwareMarkdown = buildDocxFootnoteMarkdown(normalizedMarkdown);

    const processor = unified()
      .use(remarkParse)
      .use(remarkInlineHtml)  // Convert inline HTML to MDAST nodes
      .use(remarkCjkFriendly)
      .use(remarkGfm, { singleTilde: false })
      .use(remarkMath)
      .use(remarkGemoji)
      .use(remarkGithubAlerts);  // GitHub-style alert syntax

    const source = escapePipesInTableCodeSpans(footnoteAwareMarkdown);
    const ast = processor.parse(source);
    const transformed = processor.runSync(ast, { value: source });

    this.linkDefinitions = new Map();
    visit(transformed, 'definition', (node) => {
      const defNode = node as { identifier?: string; url?: string; title?: string };
      if (defNode.identifier) {
        this.linkDefinitions.set(defNode.identifier.toLowerCase(), {
          url: defNode.url || '',
          title: defNode.title ?? null
        });
      }
    });

    return transformed as DOCXASTNode;
  }

  /**
   * Check if a node is a [toc] marker
   * Detects paragraphs containing only [toc] or [TOC]
   */
  private isTocMarker(node: DOCXASTNode): boolean {
    if (node.type !== 'paragraph') return false;
    if (!node.children || node.children.length !== 1) return false;
    
    const child = node.children[0];
    if (child.type !== 'text') return false;
    
    const text = (child.value || '').trim();
    return /^\[toc\]$/i.test(text);
  }

  /**
   * Check if a node is a [pagebreak] marker
   * Detects paragraphs containing only [pagebreak] — used by whole-book
   * export so every chapter starts on a new page (independent of the
   * user's docxHrDisplay setting).
   */
  private isPageBreakMarker(node: DOCXASTNode): boolean {
    if (node.type !== 'paragraph') return false;
    if (!node.children || node.children.length !== 1) return false;

    const child = node.children[0];
    if (child.type !== 'text') return false;

    const text = (child.value || '').trim();
    return /^\[pagebreak\]$/i.test(text);
  }

  /**
   * Convert frontmatter to DOCX elements based on display mode
   */
  private async convertFrontmatterToDocx(): Promise<FileChild[]> {
    if (!this.frontmatterContent || this.frontmatterDisplay === 'hide') {
      return [];
    }

    const elements: FileChild[] = [];
    const spacing = this.themeStyles?.default?.paragraph?.spacing || { before: 0, after: 200, line: 276 };

    if (this.frontmatterDisplay === 'table') {
      // Render as table with key-value pairs using tableConverter
      const data = this.parseFrontmatterData(this.frontmatterContent);
      const entries = Object.entries(data);
      
      if (entries.length > 0 && this.tableConverter) {
        // Create a fake table AST node for the converter
        const tableNode = {
          type: 'table',
          align: ['left', 'left'],
          children: [
            // Header row
            {
              type: 'tableRow',
              children: [
                { type: 'tableCell', children: [{ type: 'text', value: 'Property' }] },
                { type: 'tableCell', children: [{ type: 'text', value: 'Value' }] },
              ],
            },
            // Data rows
            ...entries.map(([key, value]) => ({
              type: 'tableRow',
              children: [
                { type: 'tableCell', children: [{ type: 'text', value: key }] },
                { type: 'tableCell', children: [{ type: 'text', value: value }] },
              ],
            })),
          ],
        };

        const table = await this.tableConverter.convertTable(tableNode as any);
        elements.push(table);

        // Add spacing after table
        elements.push(new Paragraph({
          text: '',
          spacing: { before: spacing.before, after: spacing.after },
        }));
      }
    } else if (this.frontmatterDisplay === 'raw') {
      // Render as raw text using code block style (reuse codeHighlighter styles)
      const codeBackground = this.themeStyles?.characterStyles?.code?.background || 'F6F8FA';
      const foregroundColor = this.themeStyles?.codeColors?.foreground || '24292E';

      const runs: TextRun[] = [];
      const lines = this.frontmatterContent.split('\n');
      
      lines.forEach((line, index) => {
        if (index > 0) {
          runs.push(new TextRun({ break: 1 }));
        }
        runs.push(new TextRun({
          text: line || ' ',
          color: foregroundColor,
        }));
      });

      elements.push(new Paragraph({
        children: runs,
        style: 'CodeBlock',
        wordWrap: true,
        shading: { fill: codeBackground },
        indent: { left: 200, right: 200 },
        border: {
          top: { color: 'E1E4E8', space: 10, style: BorderStyle.SINGLE, size: 6 },
          bottom: { color: 'E1E4E8', space: 10, style: BorderStyle.SINGLE, size: 6 },
          left: { color: 'E1E4E8', space: 10, style: BorderStyle.SINGLE, size: 6 },
          right: { color: 'E1E4E8', space: 10, style: BorderStyle.SINGLE, size: 6 },
        },
      }));

      // Add spacing after raw block
      elements.push(new Paragraph({
        text: '',
        spacing: { before: spacing.before, after: spacing.after },
      }));
    }

    return elements;
  }

  private async convertAstToDocx(ast: DOCXASTNode): Promise<FileChild[]> {
    const elements: FileChild[] = [];
    let lastNodeType: string | null = null;
    this.listInstanceCounter = 0;

    const isContainerNode = (type: string | null | undefined): type is 'table' | 'blockquote' =>
      type === 'table' || type === 'blockquote';

    const getLegacyBodyBoundaryGaps = (): { beforeContainer: number; afterContainer: number } => {
      const bodySpacing = this.themeStyles?.default.paragraph?.spacing;
      const bodyFontTwips = (this.themeStyles?.default.run.size ?? 28) * 10;
      const bodyLineTwips = bodySpacing?.line ?? bodyFontTwips;
      const bodyBefore = bodySpacing?.before ?? 0;
      const bodyAfter = bodySpacing?.after ?? 0;

      // Old docDefaults used Word's AUTO line rule (line = 240 * multiplier)
      // plus compensateParagraphSpacing(). The visible air around a body
      // paragraph therefore came from:
      //   - trailing gap before a following non-paragraph object:
      //       oldAfter + extra, where extra = lineMultiple - 240
      //   - leading gap before the NEXT body paragraph:
      //       oldBefore
      //
      // We now use an EXACT line height derived from the same body metrics,
      // so that incidental gap disappeared. Recreate just the old boundary
      // values explicitly at text/container edges.
      const lineMultiple = bodyFontTwips > 0 ? (bodyLineTwips / bodyFontTwips) : 1;
      const legacyAutoLine = Math.round(lineMultiple * 240);
      const legacyExtra = Math.max(0, legacyAutoLine - 240);
      const totalBudget = bodyBefore + bodyAfter;
      const legacyBefore = Math.max(0, Math.round((totalBudget + legacyExtra) / 2));
      const legacyAfter = Math.max(0, Math.round((totalBudget - legacyExtra) / 2));

      return {
        beforeContainer: legacyAfter + legacyExtra,
        afterContainer: legacyBefore,
      };
    };

    const bodyBoundaryGaps = getLegacyBodyBoundaryGaps();

    const getContainerGap = (type: 'table' | 'blockquote', side: 'before' | 'after'): number => {
      const spacing = type === 'table'
        ? this.themeStyles?.blockSpacing?.table
        : this.themeStyles?.blockSpacing?.blockquote;
      return spacing?.[side] ?? 120;
    };

    const pushBlockSpacer = (gapTwips: number): void => {
      if (gapTwips <= 0) return;
      elements.push(new Paragraph({
        text: '',
        spacing: { before: 0, after: gapTwips, line: 1, lineRule: 'exact' },
        alignment: AlignmentType.LEFT,
      }));
    };

    // Add frontmatter at the beginning if present and not hidden
    const frontmatterElements = await this.convertFrontmatterToDocx();
    elements.push(...frontmatterElements);
    if (frontmatterElements.length > 0) {
      lastNodeType = 'frontmatter';
    }

    if (!ast.children) return elements;

    for (let index = 0; index < ast.children.length; index++) {
      const node = ast.children[index];
      const nextNodeType = ast.children[index + 1]?.type ?? null;
      // Check if this is a [toc] marker - insert TableOfContents only when detected
      if (this.isTocMarker(node)) {
        // Insert a table of contents at this position
        const toc = new TableOfContents('Contents', {
          hyperlink: true,
          headingStyleRange: '1-6',
        });
        elements.push(toc);
        // Add a spacing paragraph after TOC
        elements.push(new Paragraph({
          text: '',
          spacing: { before: 240, after: 120 },
        }));
        lastNodeType = 'toc';
        continue;
      }

      // [pagebreak] marker: start a new page (whole-book chapter break)
      if (this.isPageBreakMarker(node)) {
        // Use pageBreakBefore instead of an explicit PageBreak run to avoid
        // an extra blank page when the break lands at the top of a page
        // (same approach as convertThematicBreak's pageBreak mode).
        elements.push(new Paragraph({
          pageBreakBefore: true,
          children: [new TextRun({ text: '', size: 1 })],
          spacing: { before: 0, after: 0, line: 1, lineRule: 'exact' },
          alignment: AlignmentType.LEFT,
        }));
        lastNodeType = 'pagebreak';
        continue;
      }

      if (this.docxHrDisplay === 'line' && node.type === 'thematicBreak' && lastNodeType === 'thematicBreak') {
        elements.push(new Paragraph({
          text: '',
          alignment: AlignmentType.LEFT,
          spacing: { before: 0, after: 0, line: 1, lineRule: 'exact' },
        }));
      }

      // Under the old auto-line-height model, body paragraphs happened to leave
      // visible air around table/blockquote containers via inherited line
      // leading. With the document-wide exact baseline that incidental gap is
      // gone, so container boundaries must be expressed explicitly.
      if (isContainerNode(node.type)) {
        if (isContainerNode(lastNodeType)) {
          pushBlockSpacer(Math.max(
            getContainerGap(lastNodeType, 'after'),
            getContainerGap(node.type, 'before')
          ));
        } else if (lastNodeType && lastNodeType !== 'pagebreak' && lastNodeType !== 'toc') {
          pushBlockSpacer(bodyBoundaryGaps.beforeContainer);
        }
      }

      const converted = await this.convertNode(node);
      if (converted) {
        if (Array.isArray(converted)) {
          elements.push(...converted);
        } else {
          elements.push(converted);
        }
      }

      // One tick per top-level block: this is the progress the reader sees when
      // the document has no images or diagrams to count at all.
      this.processedBlocks++;
      this.reportConversionProgress();

      if (isContainerNode(node.type) && nextNodeType && !isContainerNode(nextNodeType) && nextNodeType !== 'pagebreak') {
        pushBlockSpacer(bodyBoundaryGaps.afterContainer);
      }

      lastNodeType = node.type;
    }

    return elements;
  }

  private async convertNode(
    node: DOCXASTNode,
    parentStyle: Record<string, unknown> = {},
    listLevel = 0,
    blockquoteNestLevel = 0
  ): Promise<FileChild | FileChild[] | null> {
    const docxHelpers: DOCXHelpers = {
      Paragraph, TextRun, ImageRun, AlignmentType, convertInchesToTwip,
      themeStyles: this.themeStyles,
      diagramLayout: this.diagramLayout,
    };

    const pluginRenderer: PluginRenderer = this.renderer
      ? {
          render: async (
            type: string,
            content: string | object
          ) => {
            const result = await this.renderer!.render(type, content);
            if (!result) {
              throw new Error('Plugin renderer returned empty result');
            }
            if (typeof result.width !== 'number' || typeof result.height !== 'number') {
              throw new Error('Plugin renderer returned invalid dimensions');
            }

            const format = (typeof result.format === 'string' && result.format) ? result.format : 'png';
            return {
              base64: result.base64,
              width: result.width,
              height: result.height,
              format: format,
              error: (result as any).error,
            };
          },
        }
      : {
          render: async () => {
            throw new Error('Renderer not available');
          },
        };

    const pluginResult = await convertNodeToDOCX(
      node, pluginRenderer, docxHelpers, () => this.reportResourceProgress()
    );
    if (pluginResult) return pluginResult as FileChild;

    switch (node.type) {
      case 'heading':
        return await this.convertHeading(node);
      case 'paragraph':
        return await this.convertParagraph(node, parentStyle);
      case 'list':
        return await this.listConverter!.convertList(node as unknown as DOCXListNode, blockquoteNestLevel > 0);
      case 'code':
        return this.convertCodeBlock(node, listLevel, blockquoteNestLevel);
      case 'blockquote':
        return await this.blockquoteConverter!.convertBlockquote(node as unknown as DOCXBlockquoteNode, listLevel);
      case 'table':
        return await this.tableConverter!.convertTable(node as unknown as DOCXTableNode, listLevel, blockquoteNestLevel);
      case 'thematicBreak':
        return this.convertThematicBreak();
      case 'html':
        return this.convertHtml(node);
      case 'math':
        return this.convertMathBlock(node);
      default:
        return null;
    }
  }

  private async convertHeading(node: DOCXASTNode): Promise<Paragraph> {
    const levels: Record<number, typeof HeadingLevel[keyof typeof HeadingLevel]> = {
      1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2,
      3: HeadingLevel.HEADING_3, 4: HeadingLevel.HEADING_4,
      5: HeadingLevel.HEADING_5, 6: HeadingLevel.HEADING_6,
    };
    const depth = node.depth || 1;
    const headingStyle = this.themeStyles?.paragraphStyles?.[`Heading${depth}`]?.run;

    // Convert inline nodes to support styles (bold, italic, code, etc.)
    const children = await this.inlineConverter!.convertInlineNodes(
      (node.children || []) as unknown as InlineNode[],
      {
        size: headingStyle?.size,
        bold: headingStyle?.bold,
        font: headingStyle?.font,
        color: headingStyle?.color,
      }
    );

    const config: {
      children?: ParagraphChild[];
      text?: string;
      heading: typeof HeadingLevel[keyof typeof HeadingLevel];
      alignment?: typeof AlignmentType[keyof typeof AlignmentType];
    } = {
      heading: levels[depth] || HeadingLevel.HEADING_1,
    };

    if (children.length > 0) {
      config.children = children;
    } else {
      config.text = '';
    }

    return new Paragraph(config);
  }

  private async convertParagraph(node: DOCXASTNode, parentStyle: Record<string, unknown> = {}): Promise<Paragraph | Paragraph[]> {
    // Calculate first-line indent twips if applicable
    let indentTwips = 0;
    if (this.themeStyles?.firstLineIndentEnabled && this.firstLineIndent > 0) {
      const bodySizeHalfPt = this.themeStyles.default.run.size; // half-points
      const bodySizePt = bodySizeHalfPt / 2;
      const twipsPerEm = bodySizePt * 20; // 1pt = 20 twips
      indentTwips = Math.round(this.firstLineIndent * twipsPerEm);
    }

    const astChildren = (node.children || []) as unknown as { type?: string; value?: string }[];
    const significantChildren = astChildren.filter((child) => {
      if (child.type !== 'text') {
        return true;
      }
      return typeof child.value === 'string' && child.value.trim().length > 0;
    });

    // Find break positions and split AST children into segments
    const breakIndices: number[] = [];
    for (let i = 0; i < astChildren.length; i++) {
      if (astChildren[i].type === 'break') {
        breakIndices.push(i);
      }
    }

    // No hard breaks: create single paragraph
    if (breakIndices.length === 0) {
      const children = await this.inlineConverter!.convertInlineNodes(
        astChildren as unknown as InlineNode[],
        parentStyle
      );
      const isSingleImageParagraph = significantChildren.length === 1 && this.inlineConverter!.isBlockImageNode(significantChildren[0] as InlineNode);
      const isSingleDiagramParagraph = significantChildren.length === 1 && this.inlineConverter!.isBlockDiagramNode(significantChildren[0] as InlineNode);
      const paragraphAlignment = isSingleDiagramParagraph
        ? (this.diagramLayout === 'left' ? AlignmentType.LEFT : AlignmentType.CENTER)
        : isSingleImageParagraph
          ? (this.imageLayout === 'center' ? AlignmentType.CENTER : AlignmentType.LEFT)
          : undefined;
      // Image/diagram paragraphs (and any paragraph whose runs contain an
      // inline picture) must self-declare an AUTO line rule: they would
      // otherwise inherit the docDefaults baseline, and a fixed baseline
      // (lineRule exact, e.g. 公文 28pt global spacing from the theme layout)
      // clips/overlaps tall inline images. Auto lets the line expand to the
      // image height in Word/WPS.
      const containsImageRun = children.some((child) => child instanceof ImageRun);
      return new Paragraph({
        children: children.length > 0 ? children : undefined,
        text: children.length === 0 ? '' : undefined,
        ...(paragraphAlignment ? { alignment: paragraphAlignment } : {}),
        ...(indentTwips > 0 ? { indent: { firstLine: indentTwips } } : {}),
        ...(containsImageRun
          ? { spacing: { line: 240, lineRule: 'auto' as const } }
          : {}),
      });
    }

    // Has hard breaks: split into segments and create multiple paragraphs
    const paragraphs: Paragraph[] = [];
    let segmentStart = 0;

    for (let i = 0; i < breakIndices.length; i++) {
      const breakIdx = breakIndices[i];
      const isLast = (i === breakIndices.length - 1) && (breakIdx + 1 >= astChildren.length);

      if (breakIdx > segmentStart) {
        const segment = astChildren.slice(segmentStart, breakIdx);
        const children = await this.inlineConverter!.convertInlineNodes(
          segment as unknown as InlineNode[],
          parentStyle
        );
        paragraphs.push(new Paragraph({
          children: children.length > 0 ? children : undefined,
          text: children.length === 0 ? '' : undefined,
          ...(indentTwips > 0 ? { indent: { firstLine: indentTwips } } : {}),
          // Suppress spacing between sub-segments; last segment keeps default spacing.
          // Segments carrying inline images additionally self-declare an auto
          // line rule so a fixed docDefaults baseline cannot clip the picture.
          ...(isLast ? {} : { spacing: { after: 0 } }),
          ...(children.some((child) => child instanceof ImageRun)
            ? { spacing: { line: 240, lineRule: 'auto' as const } }
            : {}),
        }));
      }
      segmentStart = breakIdx + 1;
    }

    // Remaining children after the last break form the true last segment
    if (segmentStart < astChildren.length) {
      const segment = astChildren.slice(segmentStart);
      const children = await this.inlineConverter!.convertInlineNodes(
        segment as unknown as InlineNode[],
        parentStyle
      );
      paragraphs.push(new Paragraph({
        children: children.length > 0 ? children : undefined,
        text: children.length === 0 ? '' : undefined,
        ...(indentTwips > 0 ? { indent: { firstLine: indentTwips } } : {}),
        ...(children.some((child) => child instanceof ImageRun)
          ? { spacing: { line: 240, lineRule: 'auto' as const } }
          : {}),
      }));
    }

    return paragraphs.length > 0 ? paragraphs : [new Paragraph({ text: '' })];
  }

  private convertCodeBlock(node: DOCXASTNode, listLevel = 0, blockquoteNestLevel = 0): Paragraph {
    const runs = this.codeHighlighter!.getHighlightedRunsForCode(node.value ?? '', node.lang);
    const codeBackground = this.themeStyles?.characterStyles?.code?.background || 'F6F8FA';
    // Use the code fill itself as the border color so the border blends into the
    // shading (Word still needs the border to create the "space" padding ring,
    // but we don't want a visible line — especially on dark themes where a
    // hardcoded light-gray line stood out).
    const codeBorderColor = codeBackground;

    // Border space (10 points) extends outward, need to compensate with indent
    // 10 points = 200 twips (1 point = 20 twips)
    const borderSpace = 200;
    // Calculate indent based on list level (0.5 inch per level) plus border compensation
    const baseIndent = listLevel > 0 ? convertInchesToTwip(0.5 * listLevel) : 0;
    const indentLeft = baseIndent + borderSpace;
    // Right indent: border compensation + extra for each blockquote nesting level
    // Each blockquote level needs ~300 twips extra compensation for cell boundaries
    const blockquoteCompensation = blockquoteNestLevel > 0 ? 300 * blockquoteNestLevel : 0;
    const indentRight = borderSpace + blockquoteCompensation;

    return new Paragraph({
      children: runs,
      style: 'CodeBlock',
      wordWrap: true,
      shading: { fill: codeBackground },
      indent: { left: indentLeft, right: indentRight },
      border: {
        top: { color: codeBorderColor, space: 10, style: BorderStyle.SINGLE, size: 6 },
        bottom: { color: codeBorderColor, space: 10, style: BorderStyle.SINGLE, size: 6 },
        left: { color: codeBorderColor, space: 10, style: BorderStyle.SINGLE, size: 6 },
        right: { color: codeBorderColor, space: 10, style: BorderStyle.SINGLE, size: 6 },
      },
    });
  }

  private convertHtml(node: DOCXASTNode): Paragraph {
    return new Paragraph({
      children: [new TextRun({ text: '[HTML Content]', italics: true, color: '666666' })],
      alignment: AlignmentType.LEFT,
      spacing: { before: 120, after: 120 },
    });
  }

  private convertThematicBreak(): Paragraph | null {
    if (this.docxHrDisplay === 'pageBreak') {
      return new Paragraph({
        // Use pageBreakBefore instead of an explicit PageBreak run.
        // This avoids creating an extra blank page when the break happens to land
        // at the top of a page after Word's layout/pagination.
        pageBreakBefore: true,
        children: [new TextRun({ text: '', size: 1 })],
        spacing: { before: 0, after: 0, line: 1, lineRule: 'exact' },
        alignment: AlignmentType.LEFT,
      });
    }

    if (this.docxHrDisplay === 'hide') {
      // Completely omit the separator: no empty paragraph, no blank line.
      return null;
    }

    return new Paragraph({
      style: 'HorizontalRule',
      text: '',
      border: { bottom: { color: 'E1E4E8', space: 1, style: BorderStyle.SINGLE, size: 12 } },
    });
  }

  private convertMathBlock(node: DOCXASTNode): Paragraph {
    try {
      const math = convertLatex2Math(node.value || '');
      return new Paragraph({
        style: 'MathBlock',
        children: [math],
      });
    } catch (error) {
      console.warn('Math conversion error:', error);
      return new Paragraph({
        style: 'MathBlock',
        children: [new TextRun({ text: node.value || '' })],
      });
    }
  }

  private toAlignmentType(
    alignment?: string
  ): (typeof AlignmentType)[keyof typeof AlignmentType] | undefined {
    if (!alignment) return undefined;

    const normalized = alignment.trim().toLowerCase();
    if (!normalized) return undefined;

    const map: Record<string, (typeof AlignmentType)[keyof typeof AlignmentType]> = {
      left: AlignmentType.LEFT,
      center: AlignmentType.CENTER,
      right: AlignmentType.RIGHT,
      justify: AlignmentType.JUSTIFIED,
      justified: AlignmentType.JUSTIFIED,
      start: AlignmentType.START,
      end: AlignmentType.END,
    };

    const mapped = map[normalized];
    if (mapped) return mapped;

    const values = Object.values(AlignmentType) as Array<
      (typeof AlignmentType)[keyof typeof AlignmentType]
    >;
    return values.includes(normalized as any) ? (normalized as any) : undefined;
  }

  /**
   * Document-wide defaults (docDefaults). These become the global baseline
   * that every paragraph WITHOUT an explicit style/spacing inherits — i.e.
   * the "global line spacing" of the document, driven by the active theme's
   * layout scheme (body.lineHeight / body.lineRule / body.fixedLineHeight).
   *
   * Named styles (headings, tables, lists, blockquotes, code, ...) declare
   * their own spacing on top of this baseline, and image/diagram paragraphs
   * always self-declare an auto line rule (see convertParagraph and
   * convertPluginResultToDOCX) so fixed-height baselines (lineRule exact,
   * e.g. 公文 28pt) never clip or overlap tall inline charts/images.
   */
  private toDocumentDefaults(defaults: DOCXThemeStyles['default']): IDocumentDefaultsOptions {
    const paragraph: IParagraphStylePropertiesOptions | undefined = defaults.paragraph
      ? {
          spacing: defaults.paragraph.spacing,
          alignment: this.toAlignmentType(defaults.paragraph.alignment),
        }
      : undefined;

    return {
      run: defaults.run,
      paragraph,
    };
  }

  private toParagraphStyle(style: DOCXNamedParagraphStyle): IBaseParagraphStyleOptions {
    const paragraph: IParagraphStylePropertiesOptions | undefined = style.paragraph
      ? {
          spacing: style.paragraph.spacing,
          alignment: this.toAlignmentType(style.paragraph.alignment),
        }
      : undefined;

    return {
      name: style.name,
      basedOn: style.basedOn,
      next: style.next,
      run: style.run,
      paragraph,
    };
  }

  async fetchImageAsBuffer(url: string): Promise<ImageBufferResult> {
    if (this.imageCache.has(url)) {
      return this.imageCache.get(url)!;
    }
    try {
      const result = await this.resourceEmbedder.fetchImageAsBuffer(url);
      this.imageCache.set(url, result);
      return result;
    } catch (error) {
      throw new Error(`Failed to fetch image: ${url} - ${(error as Error).message}`);
    }
  }
}

export default DocxExporter;
