import {
  createRemarkMode,
  type RemarkFooterAction,
  type RemarkModeController,
  type RemarkStorageAdapter,
} from '../../../src/ui/remark-mode';
import {
  COLOR_LABELS,
  COLOR_MAP,
  formatExportText,
  truncate,
  type RemarkAnnotation,
  type RemarkColor,
} from '../../../src/ui/remark-utils';

export interface RemarkChange {
  id: string;
  before: RemarkAnnotation | null;
  after: RemarkAnnotation | null;
}

export interface AntigravityRemarkBridgeOptions {
  getContainer: () => HTMLElement | null;
  getRawMarkdown: () => string;
  readConfirmedMarkdown: () => Promise<string>;
  getDocumentUri: () => string;
  getDocumentName: () => string;
  isConfirmedLocalDoc: () => boolean;
  onRequestConfirmLocalDoc?: () => void;
  sidebarSupplement: HTMLElement;
  remarksStore: {
    get: (docKey: string) => Promise<RemarkAnnotation[]>;
    save: (docKey: string, annotations: RemarkAnnotation[], changes: RemarkChange[]) => Promise<void>;
  };
  storage: {
    get: (keys: string | string[]) => Promise<Record<string, unknown>>;
    set: (items: Record<string, unknown>) => Promise<void>;
  };
  translate: (key: string, substitutions?: string | string[]) => string;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  onAttachContext?: (text: string) => Promise<void>;
  onSendMessage?: (text: string) => Promise<void>;
  onModeChange?: (active: boolean) => void;
  onCountChange?: (count: number) => void;
  onStatus?: (message: string, persist?: boolean) => void;
}

export interface AntigravityRemarkBridge {
  isActive: () => boolean;
  hasAnnotations: () => boolean;
  isBusyAnnotating: () => boolean; // true when Remark Mode is active OR current doc has >= 1 annotation
  toggle: () => void;
  enter: () => void;
  exit: () => void;
  onDocumentChanged: () => Promise<void>;
  flushOpaqueDrafts: () => Promise<{ key: string; annotations: RemarkAnnotation[] }>;
  applyLocale: () => void;
  dispose: () => void;
}

export type LiveAnchorResult =
  | { stale: false; start: number; end: number }
  | { stale: true };

const REMARK_CONFIG_STORAGE_KEY = 'docu_remark_config_v1';
const REMARK_CONFIG_KEY = 'remarkConfig';
const SAVE_DEBOUNCE_MS = 50;
const OUTDATED_ANCHOR_LABEL = '[outdated anchor — text changed since remark; locate by quote/intent]';
const VALID_COLORS: ReadonlySet<string> = new Set<RemarkColor>(['yellow', 'green', 'blue', 'pink']);

const ACTION_ICON_ATTR = 'xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const ACTION_ICONS = {
  attach: `<svg ${ACTION_ICON_ATTR}><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>`,
  send: `<svg ${ACTION_ICON_ATTR}><path d="M22 2 11 13"/><path d="M22 2 15 22 11 13 2 9 22 2z"/></svg>`,
};

type AnnotatedWithOrphan = RemarkAnnotation & { _orphaned?: boolean };

function cleanDocumentReference(uri: string, name: string): string {
  const trimmedUri = (uri || '').trim();
  if (trimmedUri) {
    const noHash = trimmedUri.split('#', 1)[0];
    if (noHash) return noHash;
  }
  const trimmedName = (name || '').trim();
  return trimmedName || 'current document';
}

function safeFilenameOnly(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return 'current document';
  const noQuery = trimmed.split('#', 1)[0].split('?', 1)[0];
  const segments = noQuery.split(/[\\/]/).filter(Boolean);
  const base = segments.length > 0 ? segments[segments.length - 1] : noQuery;
  try {
    return decodeURIComponent(base) || 'current document';
  } catch {
    return base || 'current document';
  }
}

/**
 * Normalize a document key passed to `remarksStore.get(docKey)` / `save(docKey, annotations)`.
 * For confirmed local docs this returns the canonical URI without hash/query (matching `activeDoc.uri`);
 * for opaque docs without a URI it returns `opaque:<name>`.
 */
function normalizeDocKey(uri: string, name: string): string {
  const trimmedUri = (uri || '').trim();
  if (trimmedUri) {
    try {
      const parsed = new URL(trimmedUri);
      parsed.hash = '';
      parsed.search = '';
      if (parsed.href && parsed.href !== REMARK_CONFIG_KEY) return parsed.href;
    } catch {
      const noQuery = trimmedUri.split('#', 1)[0].split('?', 1)[0];
      if (noQuery && noQuery !== REMARK_CONFIG_KEY) return noQuery;
    }
  }
  const trimmedName = (name || '').trim();
  return trimmedName ? `opaque:${trimmedName}` : 'opaque:untitled';
}

function sanitizeAnnotation(raw: unknown): RemarkAnnotation | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === 'string' && o.id ? o.id : '';
  const selectedText = typeof o.selectedText === 'string' ? o.selectedText : '';
  const startLine = Number(o.startLine);
  if (!id || !selectedText.trim() || !Number.isFinite(startLine)) return null;
  const endLine = Number.isFinite(Number(o.endLine)) ? Number(o.endLine) : startLine;
  const color: RemarkColor = typeof o.color === 'string' && VALID_COLORS.has(o.color)
    ? o.color as RemarkColor
    : 'yellow';
  const note = typeof o.note === 'string' ? o.note : '';
  const timestamp = Number.isFinite(Number(o.timestamp)) ? Number(o.timestamp) : 0;
  const blockId = typeof o.blockId === 'string' && o.blockId ? o.blockId : undefined;
  return blockId
    ? { id, startLine, endLine, selectedText, note, color, timestamp, blockId }
    : { id, startLine, endLine, selectedText, note, color, timestamp };
}

function sanitizeAnnotations(raw: unknown): RemarkAnnotation[] {
  if (!Array.isArray(raw)) return [];
  const result: RemarkAnnotation[] = [];
  for (const item of raw) {
    const ann = sanitizeAnnotation(item);
    if (ann) result.push(ann);
  }
  return result;
}

// Compare the view's own last acknowledged snapshot. Remote additions the view
// has never loaded must not be interpreted as deletions.
function diffRemarks(base: Map<string, RemarkAnnotation>, desired: RemarkAnnotation[]): RemarkChange[] {
  const changes: RemarkChange[] = [];
  const next = new Map(desired.map(note => [note.id, note]));
  for (const [id, before] of base) {
    const after = next.get(id) ?? null;
    if (JSON.stringify(sanitizeAnnotation(before)) !== JSON.stringify(after)) changes.push({ id, before, after });
    next.delete(id);
  }
  for (const [id, after] of next) changes.push({ id, before: null, after });
  return changes;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripMarkdownSyntax(line: string): string {
  let s = line;
  // Leading block syntax: blockquotes, ATX headings, list bullets/numbers, task boxes
  s = s.replace(/^\s*(?:>\s*)+/, '');
  s = s.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/\s+#+\s*$/, '');
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '');
  // Table row pipes
  if (s.includes('|')) {
    s = s.replace(/^\s*\|/, '').replace(/\|\s*$/, '').replace(/\s*\|\s*/g, ' ');
  }
  // Inline images, links, code spans, emphasis, strikethrough, inline HTML
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  s = s.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1');
  s = s.replace(/`([^`]+)`/g, '$1');
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
  s = s.replace(/\*([^*]+)\*/g, '$1');
  s = s.replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/g, '$1$2');
  s = s.replace(/(^|[^\w])_([^_]+)_(?=[^\w]|$)/g, '$1$2');
  s = s.replace(/~~([^~]+)~~/g, '$1');
  s = s.replace(/<\/?[a-zA-Z][^>]*>/g, '');
  return normalizeWhitespace(s);
}

function findMatchesInLines(
  lines: readonly string[],
  needle: string,
  stripMd: boolean,
): Array<{ start: number; end: number }> {
  let joined = '';
  const segments: Array<{ lineIndex: number; startChar: number; endChar: number }> = [];

  for (let i = 0; i < lines.length; i++) {
    const text = stripMd ? stripMarkdownSyntax(lines[i]) : normalizeWhitespace(lines[i]);
    if (!text) continue;
    if (joined.length > 0) joined += ' ';
    const startChar = joined.length;
    joined += text;
    const endChar = joined.length;
    segments.push({ lineIndex: i, startChar, endChar });
  }

  const matches: Array<{ start: number; end: number }> = [];
  let pos = 0;
  while (pos <= joined.length - needle.length) {
    const idx = joined.indexOf(needle, pos);
    if (idx === -1) break;
    const matchEnd = idx + needle.length - 1;
    let startLineIdx = -1;
    let endLineIdx = -1;
    for (const seg of segments) {
      if (startLineIdx === -1 && seg.endChar > idx) {
        startLineIdx = seg.lineIndex;
      }
      if (seg.startChar <= matchEnd && seg.endChar > matchEnd) {
        endLineIdx = seg.lineIndex;
        break;
      }
    }
    if (startLineIdx >= 0) {
      const resolvedEnd = endLineIdx >= startLineIdx ? endLineIdx : startLineIdx;
      matches.push({ start: startLineIdx + 1, end: resolvedEnd + 1 });
    }
    pos = idx + Math.max(1, needle.length);
    if (matches.length > 1) break;
  }

  return matches;
}

/**
 * Re-verify an annotation's recorded 0-based line range against the current raw markdown.
 * Returns verified 1-based `{ start, end, stale: false }` if matched in place or uniquely
 * relocated across the document; returns `{ stale: true }` if deleted, rewritten, or ambiguous.
 */
export function resolveLiveAnchor(ann: AnnotatedWithOrphan, rawMarkdown: string): LiveAnchorResult {
  const needle = normalizeWhitespace(ann.selectedText);
  if (!needle || !rawMarkdown) return { stale: true };

  const lines = rawMarkdown.split(/\r?\n/);
  const orphaned = Boolean(ann._orphaned);

  // Step 1: Verify within recorded 0-based [startLine, endLine] window when not already flagged orphaned
  if (!orphaned && Number.isFinite(ann.startLine) && ann.startLine >= 0 && ann.startLine < lines.length) {
    const startIdx = Math.max(0, Math.floor(ann.startLine));
    const endIdx = Math.min(
      lines.length - 1,
      Math.max(startIdx, Number.isFinite(ann.endLine) ? Math.floor(ann.endLine) : startIdx),
    );
    const sliceLines = lines.slice(startIdx, endIdx + 1);
    const rawWindow = normalizeWhitespace(sliceLines.join(' '));
    const strippedWindow = normalizeWhitespace(sliceLines.map(stripMarkdownSyntax).join(' '));
    if (rawWindow.includes(needle) || strippedWindow.includes(needle)) {
      return { stale: false, start: startIdx + 1, end: endIdx + 1 };
    }
  }

  // Step 2: Scan entire rawMarkdown for a unique match (handles shifted lines)
  const strippedMatches = findMatchesInLines(lines, needle, true);
  if (strippedMatches.length === 1) {
    return { stale: false, start: strippedMatches[0].start, end: strippedMatches[0].end };
  }
  if (strippedMatches.length > 1) {
    return { stale: true };
  }

  // Fallback for literal markdown/code characters (e.g. `a * b * c` or `a || b`)
  const rawMatches = findMatchesInLines(lines, needle, false);
  if (rawMatches.length === 1) {
    return { stale: false, start: rawMatches[0].start, end: rawMatches[0].end };
  }

  return { stale: true };
}

export function createAntigravityRemarkBridge(
  options: AntigravityRemarkBridgeOptions
): AntigravityRemarkBridge {
  let disposed = false;
  let hasLoadedOnce = false;
  let currentCount = 0;
  let createdSidebar = false;

  const tSafe = (key: string, fallback: string, substitutions?: string | string[]): string => {
    try {
      const translated = options.translate(key, substitutions);
      if (translated && translated !== key) {
        if (!substitutions) return translated;
        const values = Array.isArray(substitutions) ? substitutions : [substitutions];
        return values.reduce((acc, value, idx) => acc.split(`{${idx}}`).join(value), translated);
      }
    } catch {
      // Fallback to default English label
    }
    if (!substitutions) return fallback;
    const values = Array.isArray(substitutions) ? substitutions : [substitutions];
    return values.reduce((acc, value, idx) => acc.split(`{${idx}}`).join(value), fallback);
  };

  const ensureSidebarElement = (): HTMLElement => {
    const existing = document.getElementById('remark-sidebar');
    if (existing) return existing;
    const aside = document.createElement('aside');
    aside.id = 'remark-sidebar';
    aside.className = 'remark-sidebar remark-sidebar-closed';
    aside.setAttribute('aria-label', tSafe('remark_sidebar_title', 'Remarks'));
    document.body.appendChild(aside);
    createdSidebar = true;
    return aside;
  };

  // ─── Per-document isolated remarksStore adapter (no global RMW) ───────────
  const pendingByDocKey = new Map<string, { annotations: RemarkAnnotation[]; version: number }>();
  const baseByDocKey = new Map<string, Map<string, RemarkAnnotation>>();
  let versionCounter = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const flushPendingWrites = (): Promise<void> => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (pendingByDocKey.size === 0) {
      return writeChain;
    }

    // Capture exact docKey + immutable snapshot before any async boundary so
    // switching documents can never write Document A's annotations to Document B.
    const batch: Array<{ docKey: string; annotations: RemarkAnnotation[]; version: number }> = [];
    for (const [docKey, entry] of pendingByDocKey.entries()) {
      batch.push({
        docKey,
        annotations: entry.annotations.map(a => ({ ...a })),
        version: entry.version,
      });
    }

    writeChain = writeChain.then(async () => {
      for (const item of batch) {
        try {
          if (pendingByDocKey.get(item.docKey)?.version !== item.version) continue;
          const base = baseByDocKey.get(item.docKey) ?? new Map<string, RemarkAnnotation>();
          const changes = diffRemarks(base, item.annotations);
          if (changes.length) await options.remarksStore.save(item.docKey, item.annotations, changes);
          for (const { id, after } of changes) {
            if (after) base.set(id, after);
            else base.delete(id);
          }
          baseByDocKey.set(item.docKey, base);
          const current = pendingByDocKey.get(item.docKey);
          if (current && current.version === item.version) {
            pendingByDocKey.delete(item.docKey);
          }
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          const advice = reason.endsWith('Draft retained for this conversation.')
            ? 'Reopen this document to find it under Recovered drafts.'
            : 'Copy your draft before reloading this view.';
          options.onStatus?.(`Remarks for ${item.docKey} are unsaved. ${reason} ${advice}`, true);
        }
      }
    });

    return writeChain;
  };

  const scheduleFlush = (): void => {
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void flushPendingWrites();
    }, SAVE_DEBOUNCE_MS);
  };

  const storageAdapter: RemarkStorageAdapter = {
    async get(keys: string[]): Promise<Record<string, unknown>> {
      const out: Record<string, unknown> = {};

      for (const key of keys) {
        if (key === REMARK_CONFIG_KEY) {
          try {
            const data = await options.storage.get([REMARK_CONFIG_STORAGE_KEY]);
            if (data?.[REMARK_CONFIG_STORAGE_KEY] && typeof data[REMARK_CONFIG_STORAGE_KEY] === 'object') {
              out[REMARK_CONFIG_KEY] = data[REMARK_CONFIG_STORAGE_KEY];
            }
          } catch {
            // Use default UI prefs if config read fails
          }
          continue;
        }

        const pending = pendingByDocKey.get(key);
        if (pending) {
          out[key] = pending.annotations.map(a => ({ ...a }));
          continue;
        }

        try {
          const loaded = await options.remarksStore.get(key);
          const sanitized: RemarkAnnotation[] = [];
          const base = new Map<string, RemarkAnnotation>();
          for (const original of loaded) {
            const clean = sanitizeAnnotation(original);
            if (!clean) continue;
            base.set(clean.id, original);
            sanitized.push(clean);
          }
          baseByDocKey.set(key, base);
          if (sanitized.length > 0) {
            out[key] = sanitized;
          }
        } catch {
          // The UI starts empty on a failed read. It can only propose additions.
          baseByDocKey.delete(key);
        }
      }

      return out;
    },

    async set(items: Record<string, unknown>): Promise<void> {
      let hasDocUpdates = false;
      for (const [key, value] of Object.entries(items)) {
        if (key === REMARK_CONFIG_KEY) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const clonedConfig = { ...(value as Record<string, unknown>) };
            writeChain = writeChain
              .then(() => options.storage.set({ [REMARK_CONFIG_STORAGE_KEY]: clonedConfig }))
              .catch(() => {});
          }
          continue;
        }
        const sanitized = sanitizeAnnotations(value);
        pendingByDocKey.set(key, {
          annotations: sanitized,
          version: ++versionCounter,
        });
        hasDocUpdates = true;
      }

      if (hasDocUpdates) {
        scheduleFlush();
      }
    },
  };

  // ─── High-signal Agent review prompt builder ──────────────────────────────
  interface BuiltReviewPrompt {
    prompt: string;
    staleCount: number;
    unconfirmed: boolean;
  }

  const buildAgentReviewPrompt = (
    annotations: AnnotatedWithOrphan[],
    confirmedLocalDoc: boolean,
    docRef: string,
    rawMarkdown: string | null,
  ): BuiltReviewPrompt => {
    if (annotations.length === 0) {
      return { prompt: '', staleCount: 0, unconfirmed: !confirmedLocalDoc };
    }

    const sorted = [...annotations].sort((a, b) => a.startLine - b.startLine);
    const noteLabel = tSafe('remark_export_note', 'Note');
    const colorLabels: Record<RemarkColor, string> = {
      yellow: tSafe('remark_color_yellow', COLOR_LABELS.yellow),
      green: tSafe('remark_color_green', COLOR_LABELS.green),
      blue: tSafe('remark_color_blue', COLOR_LABELS.blue),
      pink: tSafe('remark_color_pink', COLOR_LABELS.pink),
    };

    // Unconfirmed opaque file: never emit file:/// paths or #L edit directives
    if (!confirmedLocalDoc) {
      const safeName = safeFilenameOnly(options.getDocumentName());
      const intro = tSafe('remark_export_intro', 'I reviewed **{0}** and have the following feedback:', safeName);
      const itemLines = sorted.map((ann, idx) => {
        const label = colorLabels[ann.color] || COLOR_LABELS[ann.color];
        const quote = truncate(normalizeWhitespace(ann.selectedText), 120);
        const note = ann.note.trim();
        let line = `${idx + 1}. [${COLOR_MAP[ann.color].emoji} ${label}]: "${quote}"`;
        if (note) line += `\n   ${noteLabel}: "${note}"`;
        return line;
      });
      const prompt = [
        `[docu.md Review] Document: ${safeName} (local file path unconfirmed)`,
        '',
        intro,
        '',
        ...itemLines,
        '',
        `Note: The local file path for \`${safeName}\` is unconfirmed in docu.md. Do not assume a workspace path or edit local files without verifying the target path first; address this feedback using the quoted excerpts and notes above.`,
      ].join('\n');
      return { prompt, staleCount: 0, unconfirmed: true };
    }

    const missingAnchorLabel = rawMarkdown === null
      ? '[source unavailable — locate by quote/intent]'
      : OUTDATED_ANCHOR_LABEL;
    const resolvedItems = sorted.map(ann => ({
      ann,
      anchor: resolveLiveAnchor(ann, rawMarkdown ?? ''),
    }));

    const verifiedOneBased: RemarkAnnotation[] = [];
    const staleItems: AnnotatedWithOrphan[] = [];

    for (const item of resolvedItems) {
      if (!item.anchor.stale) {
        verifiedOneBased.push({
          ...item.ann,
          startLine: item.anchor.start,
          endLine: item.anchor.end,
        });
      } else {
        staleItems.push(item.ann);
      }
    }

    const intro = tSafe('remark_export_intro', 'I reviewed **{0}** and have the following feedback:', docRef);
    const bodySections: string[] = [];

    if (verifiedOneBased.length > 0) {
      bodySections.push(
        formatExportText(verifiedOneBased, docRef, {
          intro,
          noteLabel,
          colorLabels,
        }),
      );
    } else {
      bodySections.push(intro);
    }

    if (staleItems.length > 0) {
      // Count verified groups so numbering continues cleanly without stale line numbers
      const verifiedGroupKeys = new Set(verifiedOneBased.map(a => `${a.startLine}-${a.endLine}`));
      let nextIdx = verifiedGroupKeys.size + 1;
      const staleBodyLines = staleItems.map(ann => {
        const label = colorLabels[ann.color] || COLOR_LABELS[ann.color];
        const quote = truncate(normalizeWhitespace(ann.selectedText), 120);
        const note = ann.note.trim();
        let line = `${nextIdx++}. [${COLOR_MAP[ann.color].emoji} ${label}] ${missingAnchorLabel}: "${quote}"`;
        if (note) line += `\n   ${noteLabel}: "${note}"`;
        return line;
      });
      bodySections.push(staleBodyLines.join('\n'));
    }

    const anchorLines = resolvedItems.map(({ ann, anchor }, idx) => {
      const label = colorLabels[ann.color] || COLOR_LABELS[ann.color];
      const quote = truncate(normalizeWhitespace(ann.selectedText), 120);
      const note = ann.note.trim();
      const noteSuffix = note ? ` — ${noteLabel}: "${note}"` : '';
      if (anchor.stale) {
        return `- #${idx + 1} [${label}] ${missingAnchorLabel} ("${quote}")${noteSuffix}`;
      }
      const lineAnchor = `${docRef}#L${anchor.start}-L${anchor.end}`;
      return `- #${idx + 1} [${label}] ${lineAnchor} ("${quote}")${noteSuffix}`;
    });

    const instruction = staleItems.length === 0
      ? `Please revise ${docRef} at the anchored lines above to address each remark while keeping unrelated sections intact.`
      : verifiedOneBased.length === 0
        ? `Please review ${docRef} and address each remark above by locating the relevant passages by quote/intent while keeping unrelated sections intact.`
        : `Please revise ${docRef} at the verified anchored lines above and locate any outdated remarks by quote/intent, keeping unrelated sections intact.`;

    const prompt = [
      `[docu.md Review] Document: ${docRef}`,
      '',
      bodySections.join('\n'),
      '',
      'Source anchors:',
      ...anchorLines,
      '',
      instruction,
    ].join('\n');

    return { prompt, staleCount: staleItems.length, unconfirmed: false };
  };

  const prepareReview = async (annotations: AnnotatedWithOrphan[]) => {
    const confirmed = options.isConfirmedLocalDoc();
    if (!confirmed) {
      options.onRequestConfirmLocalDoc?.();
      return buildAgentReviewPrompt(annotations, false, '', '');
    }
    // Capture the reference and initiate the read in the same turn, before navigation can change the target.
    const docRef = cleanDocumentReference(options.getDocumentUri(), options.getDocumentName());
    const markdown = await options.readConfirmedMarkdown().catch(() => null);
    return buildAgentReviewPrompt(annotations, true, docRef, markdown);
  };

  // ─── Native Antigravity sidebar footer actions ────────────────────────────
  const customFooterActions: RemarkFooterAction[] = [];

  if (options.canSendMessage && options.onSendMessage) {
    const sendHandler = options.onSendMessage;
    customFooterActions.push({
      id: 'send-review',
      label: 'Send Review to Agent',
      title: 'Send all remarks with source line anchors to the Agent conversation',
      iconSvg: ACTION_ICONS.send,
      primary: true,
      onClick: async (annotations) => {
        const { prompt, staleCount, unconfirmed } = await prepareReview(annotations);
        void flushPendingWrites();
        if (!prompt) return;
        try {
          await sendHandler(prompt);
          const noun = annotations.length === 1 ? 'remark' : 'remarks';
          if (unconfirmed) {
            options.onStatus?.(`Sent ${annotations.length} ${noun} to Agent (local file path unconfirmed; sent without file:// anchors).`);
          } else if (staleCount > 0) {
            const staleNoun = staleCount === 1 ? 'remark' : 'remarks';
            options.onStatus?.(`Sent ${annotations.length} ${noun} to Agent (${staleCount} ${staleNoun} without verified line anchors).`);
          } else {
            options.onStatus?.(`Sent ${annotations.length} ${noun} to Agent.`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          options.onStatus?.(`Failed to send review to Agent: ${msg}`);
        }
      },
    });
  }

  if (options.canUpdateContext && options.onAttachContext) {
    const attachHandler = options.onAttachContext;
    customFooterActions.push({
      id: 'attach-context',
      label: 'Attach to Next Message',
      title: 'Attach remarks and source line anchors to the Agent context for your next message',
      iconSvg: ACTION_ICONS.attach,
      primary: false,
      onClick: async (annotations) => {
        const { prompt, staleCount, unconfirmed } = await prepareReview(annotations);
        void flushPendingWrites();
        if (!prompt) return;
        try {
          await attachHandler(prompt);
          const noun = annotations.length === 1 ? 'remark' : 'remarks';
          if (unconfirmed) {
            options.onStatus?.(`Attached ${annotations.length} ${noun} to next message (local file path unconfirmed; omitted file:// anchors).`);
          } else if (staleCount > 0) {
            const staleNoun = staleCount === 1 ? 'remark' : 'remarks';
            options.onStatus?.(`Attached ${annotations.length} ${noun} to next message (${staleCount} ${staleNoun} without verified line anchors).`);
          } else {
            options.onStatus?.(`Attached ${annotations.length} ${noun} to next message.`);
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          options.onStatus?.(`Failed to attach remarks: ${msg}`);
        }
      },
    });
  }

  // ─── Underlying Remark Mode controller ────────────────────────────────────
  const getStorageKey = () => {
    const base = normalizeDocKey(options.getDocumentUri(), options.getDocumentName());
    return options.isConfirmedLocalDoc() || base.startsWith('opaque:') ? base : `opaque:${base}`;
  };
  const controller: RemarkModeController = createRemarkMode({
    getContainer: options.getContainer,
    getRawMarkdown: options.getRawMarkdown,
    translate: options.translate,
    storageAdapter,
    lineNumberOffset: 1,
    getStorageKey,
    documentLabel: () => options.isConfirmedLocalDoc()
      ? cleanDocumentReference(options.getDocumentUri(), options.getDocumentName())
      : safeFilenameOnly(options.getDocumentName()),
    customFooterActions,
    sidebarSupplement: options.sidebarSupplement,
    onModeChange: (active: boolean) => {
      options.onModeChange?.(active);
    },
    onAnnotationCountChange: (count: number) => {
      currentCount = count;
      options.onCountChange?.(count);
    },
  });

  const handlePageHide = (): void => {
    void flushPendingWrites();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHide);
  }

  const enter = (): void => {
    if (disposed) return;
    ensureSidebarElement();
    controller.enter();
    if (!hasLoadedOnce) {
      hasLoadedOnce = true;
      void controller.loadAnnotations();
    }
  };

  const exit = (): void => {
    if (disposed) return;
    void flushPendingWrites();
    controller.exit();
  };

  const toggle = (): void => {
    if (disposed) return;
    if (controller.isActive()) exit();
    else enter();
  };

  const onDocumentChanged = async (): Promise<void> => {
    if (disposed) return;
    await flushPendingWrites();
    hasLoadedOnce = true;
    await controller.loadAnnotations();
  };

  const applyLocale = (): void => {
    if (disposed) return;
    const sidebar = document.getElementById('remark-sidebar');
    if (sidebar) {
      sidebar.setAttribute('aria-label', tSafe('remark_sidebar_title', 'Remarks'));
    }
    controller.applyLocale();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
    }
    void flushPendingWrites();
    controller.dispose();
    if (createdSidebar) {
      document.getElementById('remark-sidebar')?.remove();
      createdSidebar = false;
    }
  };

  return {
    isActive: () => controller.isActive(),
    hasAnnotations: () => currentCount > 0,
    isBusyAnnotating: () => controller.isActive() || currentCount > 0,
    toggle,
    enter,
    exit,
    onDocumentChanged,
    flushOpaqueDrafts: async () => {
      const key = getStorageKey();
      controller.flushPendingEdits();
      await flushPendingWrites();
      return { key, annotations: await options.remarksStore.get(key) };
    },
    applyLocale,
    dispose,
  };
}
