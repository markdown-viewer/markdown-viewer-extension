export interface HeadingAnchorsOptions {
  container: HTMLElement;
  getCopyTarget: (slug: string) => string;
  copyText: (text: string) => Promise<void>;
  onCopyError?: (error: unknown) => void;
  onCopied?: (target: string) => void;
  translate?: (key: string) => string;
}

const STYLE_ID = 'docu-heading-anchors-styles';
const ANCHOR_CLASS = 'docu-heading-anchor';
const HEADING_SELECTOR = 'h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]';
const COPIED_RESET_MS = 1400;

const containerOptions = new WeakMap<HTMLElement, HeadingAnchorsOptions>();
const resetTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();

function ensureHeadingAnchorStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  const nonce = (document.querySelector('script[nonce], style[nonce]') as HTMLElement | null)?.nonce || '';
  if (nonce) style.nonce = nonce;
  style.textContent = `
    .${ANCHOR_CLASS} {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      float: inline-end;
      position: relative;
      margin-block-start: -2em;
      padding: 0 0.2em;
      min-width: 1.1em;
      height: 1.1em;
      border: 0;
      border-radius: 4px;
      background: transparent;
      color: var(--color-text-secondary, color-mix(in srgb, currentColor 58%, transparent));
      font: 400 0.82em/1 var(--font-sans, system-ui, sans-serif);
      vertical-align: middle;
      text-decoration: none;
      cursor: pointer;
      user-select: none;
      opacity: 0;
      transition: opacity 0.12s ease, color 0.12s ease, background 0.12s ease;
    }
    .${ANCHOR_CLASS}::before {
      content: "#";
    }
    .${ANCHOR_CLASS}.is-copied::before {
      content: "\\2713";
    }
    h1:hover + .${ANCHOR_CLASS},
    h2:hover + .${ANCHOR_CLASS},
    h3:hover + .${ANCHOR_CLASS},
    h4:hover + .${ANCHOR_CLASS},
    h5:hover + .${ANCHOR_CLASS},
    h6:hover + .${ANCHOR_CLASS},
    .${ANCHOR_CLASS}:hover,
    .${ANCHOR_CLASS}:focus-visible,
    .${ANCHOR_CLASS}.is-copied {
      opacity: 1;
    }
    .${ANCHOR_CLASS}:focus-visible {
      outline: 2px solid currentColor;
      outline-offset: 2px;
    }
    .${ANCHOR_CLASS}:hover {
      color: var(--color-theme-accent, var(--color-primary, #2563eb));
      background: color-mix(in srgb, currentColor 10%, transparent);
    }
    .${ANCHOR_CLASS}.is-copied {
      color: var(--color-theme-accent, var(--color-primary, #2563eb));
    }
    @media print {
      .${ANCHOR_CLASS},
      [data-docu-ui="heading-anchor"] {
        display: none !important;
      }
    }
  `;
  document.head.appendChild(style);
}

function resolveAnchorLabel(translate?: (key: string) => string): string {
  if (translate) {
    try {
      const label = translate('heading_anchor_title');
      if (label && label !== 'heading_anchor_title') return label;
    } catch {
      // Fallback to English label
    }
  }
  return 'Link to this section';
}

function attachDelegatedClick(container: HTMLElement): void {
  container.addEventListener('click', (event) => {
    const targetEl = event.target as HTMLElement | null;
    const button = targetEl?.closest(`button.${ANCHOR_CLASS}`) as HTMLButtonElement | null;
    if (!button || !container.contains(button)) return;

    event.preventDefault();
    event.stopPropagation();

    const opts = containerOptions.get(container);
    if (!opts) return;

    const slug = button.dataset.headingSlug;
    if (!slug) return;

    const copyTarget = opts.getCopyTarget(slug);
    void Promise.resolve(opts.copyText(copyTarget))
      .then(() => {
        const prevTimer = resetTimers.get(button);
        if (prevTimer) clearTimeout(prevTimer);

        button.classList.add('is-copied');
        button.dataset.copied = 'true';

        const timer = setTimeout(() => {
          button.classList.remove('is-copied');
          delete button.dataset.copied;
          resetTimers.delete(button);
        }, COPIED_RESET_MS);
        resetTimers.set(button, timer);

        opts.onCopied?.(copyTarget);
      })
      .catch(error => opts.onCopyError?.(error));
  });
}

export function applyHeadingAnchors(options: HeadingAnchorsOptions): void {
  const { container, translate } = options;
  if (!container) return;

  ensureHeadingAnchorStyles();

  const alreadyBound = containerOptions.has(container);
  containerOptions.set(container, options);
  if (!alreadyBound) {
    attachDelegatedClick(container);
  }

  const label = resolveAnchorLabel(translate);
  const headings = container.querySelectorAll<HTMLElement>(HEADING_SELECTOR);

  headings.forEach((heading) => {
    const slug = heading.id;
    if (!slug) return;

    const next = heading.nextElementSibling;
    const button = next instanceof HTMLButtonElement && next.classList.contains(ANCHOR_CLASS)
      ? next : document.createElement('button');
    button.type = 'button';
    button.className = ANCHOR_CLASS;
    button.dataset.docuUi = 'heading-anchor';
    button.dataset.headingSlug = slug;
    const accessibleLabel = `${label}: ${heading.textContent?.trim() || slug}`;
    button.setAttribute('aria-label', accessibleLabel);
    button.title = accessibleLabel;
    button.contentEditable = 'false';
    if (next !== button) heading.after(button);
  });
}
