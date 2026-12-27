const RENDER_REQUEST_EVENT = 'mv:render-request';
const ANCHOR_REQUEST_EVENT = 'mv:scroll-to-anchor-request';
const EXPORT_REQUEST_EVENT = 'mv:export-request';
const LOCATE_REQUEST_EVENT = 'mv:locate-request';
const CLEAR_LOCATE_REQUEST_EVENT = 'mv:clear-locate-request';
const RESPONSE_EVENT = 'mv:response';
const READY_ATTRIBUTE = 'data-mv-ready';
// The isolated-world runtime attaches asynchronously (platform/localization
// init), so a page calling render() before attachment would otherwise wait
// forever for a response nobody will ever send. Bound the wait and reject
// with a clear error instead.
const READY_TIMEOUT_MS = 10000;

export {};

function createRequestId(): string {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function waitForResponseCancellable<T>(target: HTMLElement, requestId: string): {
  promise: Promise<T>;
  dispose: () => void;
  reject: (error: Error) => void;
} {
  let onResponse: (event: Event) => void = () => undefined;
  let settled = false;
  let rejectPromise: ((error: Error) => void) | null = null;
  const dispose = (): void => {
    target.removeEventListener(RESPONSE_EVENT, onResponse as EventListener);
  };
  const promise = new Promise<T>((resolve, reject) => {
    rejectPromise = reject;
    onResponse = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId?: string; ok?: boolean; error?: string; result?: unknown }>).detail;
      if (!detail || detail.requestId !== requestId) return;
      if (settled) return;
      settled = true;
      dispose();
      if (detail.ok) {
        resolve(detail.result as T);
        return;
      }
      reject(new Error(detail.error || 'Unknown markdown-viewer error'));
    };
    target.addEventListener(RESPONSE_EVENT, onResponse as EventListener);
  });
  const reject = (error: Error): void => {
    if (settled) return;
    settled = true;
    dispose();
    rejectPromise?.(error);
  };
  return { promise, dispose, reject };
}

interface MarkdownViewerLocateOptions {
  endLine?: number;
  behavior?: 'auto' | 'smooth';
  highlight?: boolean;
  topOffset?: number;
  timeoutMs?: number;
}

interface MarkdownViewerLocateResult {
  status: 'located' | 'not-found';
  line: number;
  endLine?: number;
  blockId?: string;
  blockIds?: string[];
  precision?: 'block' | 'line';
  reason?: string;
}

type PendingRequest = () => void;

class MarkdownViewerElementProxy extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['value', 'scroll-line', 'mode', 'scroll-container', READY_ATTRIBUTE];
  }

  private attached = false;
  private pending: PendingRequest[] = [];
  private notAttachedWarnTimer: ReturnType<typeof setTimeout> | undefined;
  private warnedNotAttached = false;
  private pendingLocateCancels = new Set<() => void>();
  private pendingResponseAborters = new Set<(error: Error) => void>();

  private cancelPendingLocates(): void {
    const cancels = Array.from(this.pendingLocateCancels);
    this.pendingLocateCancels.clear();
    for (const cancel of cancels) cancel();
  }

  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return;
    if (name === READY_ATTRIBUTE) {
      if (newValue !== null) {
        this.flushPending();
      } else {
        // Runtime cleanup removed the ready marker: stop treating this element
        // as attached, settle in-flight requests instead of hanging, and queue
        // later calls until a runtime signals attachment again.
        this.attached = false;
        this.cancelPendingLocates();
        const aborters = Array.from(this.pendingResponseAborters);
        this.pendingResponseAborters.clear();
        for (const abort of aborters) {
          abort(new Error('markdown-viewer runtime detached: the extension runtime was cleaned up or disconnected.'));
        }
      }
      return;
    }
    if (name === 'value') {
      this.cancelPendingLocates();
      if (newValue !== null) {
        this.warnIfRuntimeNeverAttaches();
      }
    }
  }

  connectedCallback(): void {
    // Covers the case where the runtime attached before this element was
    // upgraded (the ready attribute is already present when we start).
    if (this.hasAttribute(READY_ATTRIBUTE)) {
      this.flushPending();
      return;
    }
    if (this.hasAttribute('value')) {
      this.warnIfRuntimeNeverAttaches();
    }
  }

  /**
   * render()/export() reject once the ready timeout expires, but a page that only
   * sets `value` would otherwise stay blank with no clue why (host-page reports of
   * "element present, nothing rendered" are impossible to diagnose from that).
   * Report the same condition once, with the element identity included.
   */
  private warnIfRuntimeNeverAttaches(): void {
    if (this.attached || this.warnedNotAttached || this.notAttachedWarnTimer !== undefined) {
      return;
    }
    this.notAttachedWarnTimer = setTimeout(() => {
      this.notAttachedWarnTimer = undefined;
      if (this.attached || this.warnedNotAttached) return;
      this.warnedNotAttached = true;
      console.error(
        '[markdown-viewer] content was requested for this element but the extension runtime never ' +
        'attached, so nothing was rendered. Check that the Markdown Viewer extension is installed and ' +
        'allowed on this site, then reload the page. ' +
        `(element: <markdown-viewer${this.id ? ` id="${this.id}"` : ''}` +
        `${this.getAttribute('mode') ? ` mode="${this.getAttribute('mode')}"` : ''}>)`,
      );
    }, READY_TIMEOUT_MS);
  }

  /**
   * The extension's runtime (isolated world) attaches asynchronously after
   * this proxy is defined. render()/scrollToAnchor() called before attachment
   * used to dispatch events nobody listened to — render() hung forever.
   * Queue those calls and flush them as soon as the runtime signals
   * attachment via the data-mv-ready attribute.
   */
  private waitForRuntime(): Promise<void> {
    if (this.attached) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onReady: PendingRequest = () => {
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        const index = this.pending.indexOf(onReady);
        if (index >= 0) this.pending.splice(index, 1);
        reject(new Error(
          'markdown-viewer runtime not attached: the extension did not initialize this element. ' +
          'Make sure the Markdown Viewer extension is installed and active on this page.',
        ));
      }, READY_TIMEOUT_MS);
      this.pending.push(onReady);
    });
  }

  private flushPending(): void {
    this.attached = true;
    if (this.notAttachedWarnTimer !== undefined) {
      clearTimeout(this.notAttachedWarnTimer);
      this.notAttachedWarnTimer = undefined;
    }
    const pending = this.pending.splice(0);
    for (const onReady of pending) onReady();
  }

  private async requestWithResponse<T>(eventName: string, detail: Record<string, unknown>): Promise<T> {
    const requestId = createRequestId();
    const response = waitForResponseCancellable<T>(this, requestId);
    this.pendingResponseAborters.add(response.reject);
    try {
      this.dispatchEvent(new CustomEvent(eventName, {
        detail: { ...detail, requestId },
        bubbles: true,
        composed: true,
      }));
      return await response.promise;
    } finally {
      this.pendingResponseAborters.delete(response.reject);
      response.dispose();
    }
  }

  async render(markdown: string): Promise<void> {
    this.cancelPendingLocates();
    await this.waitForRuntime();
    return this.requestWithResponse<void>(RENDER_REQUEST_EVENT, { markdown });
  }

  scrollToAnchor(anchor: string): void {
    void this.waitForRuntime().then(() => {
      this.dispatchEvent(new CustomEvent(ANCHOR_REQUEST_EVENT, {
        detail: { anchor },
        bubbles: true,
        composed: true,
      }));
    }).catch(() => {
      // Runtime never attached — the anchor navigation cannot be delivered.
    });
  }

  /**
   * Export the current document, mirroring the standalone preview toolbar's
   * export menu. Supported formats:
   * 'docx' | 'epub' | 'html' | 'pdf' (print) | 'save' (raw markdown file);
   * 'docs' is accepted as an alias for 'docx'.
   * Resolves when the export completes; rejects on failure.
   */
  async export(
    format: 'docx' | 'docs' | 'epub' | 'html' | 'pdf' | 'save',
    options?: { filename?: string; title?: string },
  ): Promise<void> {
    await this.waitForRuntime();
    return this.requestWithResponse<void>(EXPORT_REQUEST_EVENT, { format, ...(options || {}) });
  }

  getCurrentLine(): number | null {
    const raw = this.getAttribute('data-mv-current-line');
    if (!raw) return null;
    const line = Number.parseFloat(raw);
    return Number.isFinite(line) ? line : null;
  }

  /**
   * Locate a 0-based source line, scroll it into view, highlight it and
   * resolve with an explicit result. Rejects only when the extension runtime
   * is not attached (same semantics as render()).
   */
  async locateLine(
    line: number,
    options?: MarkdownViewerLocateOptions,
  ): Promise<MarkdownViewerLocateResult> {
    this.cancelPendingLocates();
    const cancelledResult: MarkdownViewerLocateResult = {
      status: 'not-found',
      line,
      reason: 'cancelled',
    };
    let settled = false;
    let resolveCancel: ((result: MarkdownViewerLocateResult) => void) | null = null;
    const cancelPromise = new Promise<MarkdownViewerLocateResult>((resolve) => {
      resolveCancel = resolve;
    });
    const disposeResponse: { current?: () => void } = {};
    let cancel: () => void = () => undefined;
    cancel = (): void => {
      if (settled) return;
      settled = true;
      this.pendingLocateCancels.delete(cancel);
      disposeResponse.current?.();
      resolveCancel?.(cancelledResult);
    };
    this.pendingLocateCancels.add(cancel);

    const run = (async (): Promise<MarkdownViewerLocateResult> => {
      await this.waitForRuntime();
      if (settled) return cancelledResult;
      const requestId = createRequestId();
      const response = waitForResponseCancellable<MarkdownViewerLocateResult>(this, requestId);
      disposeResponse.current = response.dispose;
      this.dispatchEvent(new CustomEvent(LOCATE_REQUEST_EVENT, {
        detail: { requestId, line, options },
        bubbles: true,
        composed: true,
      }));
      return response.promise;
    })();

    try {
      return await Promise.race([run, cancelPromise]);
    } finally {
      settled = true;
      this.pendingLocateCancels.delete(cancel);
      disposeResponse.current?.();
    }
  }

  clearLocate(): void {
    this.cancelPendingLocates();
    void this.waitForRuntime().then(() => {
      this.dispatchEvent(new CustomEvent(CLEAR_LOCATE_REQUEST_EVENT, {
        bubbles: true,
        composed: true,
      }));
    }).catch(() => {
      // Runtime never attached — nothing to clear.
    });
  }

  get value(): string | undefined {
    return this.getAttribute('value') ?? undefined;
  }

  set value(markdown: string | undefined) {
    if (markdown === undefined) {
      this.removeAttribute('value');
      return;
    }
    this.setAttribute('value', markdown);
  }

  get mode(): 'inline' | 'iframe' | undefined {
    const value = this.getAttribute('mode');
    return value === 'inline' || value === 'iframe' ? value : undefined;
  }

  set mode(mode: 'inline' | 'iframe' | undefined) {
    if (mode === undefined) {
      this.removeAttribute('mode');
      return;
    }
    this.setAttribute('mode', mode);
  }

  get scrollLine(): number | undefined {
    const raw = this.getAttribute('scroll-line');
    if (!raw) return undefined;
    const line = Number.parseFloat(raw);
    return Number.isFinite(line) ? line : undefined;
  }

  set scrollLine(line: number | undefined) {
    if (line === undefined || Number.isNaN(line)) {
      this.removeAttribute('scroll-line');
      return;
    }
    this.setAttribute('scroll-line', String(line));
  }

  get scrollContainer(): string | undefined {
    return this.getAttribute('scroll-container') ?? undefined;
  }

  set scrollContainer(selector: string | undefined) {
    if (selector === undefined) {
      this.removeAttribute('scroll-container');
      return;
    }
    this.setAttribute('scroll-container', selector);
  }
}

if (globalThis.customElements && !globalThis.customElements.get('markdown-viewer')) {
  globalThis.customElements.define('markdown-viewer', MarkdownViewerElementProxy);
}