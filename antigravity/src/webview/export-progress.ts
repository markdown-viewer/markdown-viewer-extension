import {
  PROGRESS_RING_CIRCUMFERENCE,
  ringOffsetFor,
} from '../../../chrome/src/webview/ui/progress-ring';

export interface ExportProgressController {
  begin: (indeterminate?: boolean) => void;
  update: (completed: number, total: number) => void;
  restore: () => void;
  isActive: () => boolean;
}

const STYLE_ID = 'docu-export-progress-styles';
const INDETERMINATE_OFFSET = (PROGRESS_RING_CIRCUMFERENCE * 0.72).toFixed(2);

function ensureProgressRingStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  const nonce = (document.querySelector('script[nonce], style[nonce]') as HTMLElement | null)?.nonce || '';
  if (nonce) style.nonce = nonce;
  style.textContent = `
    .is-exporting .docu-export-ring {
      display: block;
      width: 16px;
      height: 16px;
      color: currentColor;
    }
    .is-exporting .docu-export-ring-bar {
      transition: stroke-dashoffset 0.14s ease-out;
    }
    .is-exporting.is-indeterminate .docu-export-ring {
      animation: docu-export-ring-spin 0.9s linear infinite;
    }
    @keyframes docu-export-ring-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }
  `;
  document.head.appendChild(style);
}

function buildRingSvg(indeterminate: boolean): string {
  const offset = indeterminate ? INDETERMINATE_OFFSET : String(PROGRESS_RING_CIRCUMFERENCE);
  return (
    `<svg class="docu-export-ring" width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">`
    + `<circle class="docu-export-ring-track" cx="9" cy="9" r="7" stroke="currentColor" stroke-width="2" fill="none" opacity="0.28"/>`
    + `<circle class="docu-export-ring-bar" cx="9" cy="9" r="7" stroke="currentColor" stroke-width="2" stroke-linecap="round" fill="none"`
    + ` stroke-dasharray="${PROGRESS_RING_CIRCUMFERENCE}" stroke-dashoffset="${offset}" transform="rotate(-90 9 9)"/>`
    + `</svg>`
  );
}

export function createExportProgressRing(button: HTMLButtonElement): ExportProgressController {
  let active = false;
  let originalHtml = '';

  const begin = (indeterminate = false): void => {
    ensureProgressRingStyles();
    if (!active) {
      originalHtml = button.innerHTML;
      active = true;
      button.disabled = true;
      button.setAttribute('aria-busy', 'true');
      button.classList.add('is-exporting');
      button.innerHTML = buildRingSvg(indeterminate);
    } else {
      const circle = button.querySelector<SVGCircleElement>('.docu-export-ring-bar');
      if (circle && indeterminate) {
        circle.style.strokeDashoffset = INDETERMINATE_OFFSET;
      }
    }
    button.classList.toggle('is-indeterminate', indeterminate);
  };

  const update = (completed: number, total: number): void => {
    if (!active) return;
    button.classList.remove('is-indeterminate');
    const circle = button.querySelector<SVGCircleElement>('.docu-export-ring-bar');
    if (!circle) return;
    circle.style.strokeDashoffset = String(ringOffsetFor(completed, total));
  };

  const restore = (): void => {
    if (!active) return;
    active = false;
    button.innerHTML = originalHtml;
    originalHtml = '';
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.classList.remove('is-exporting', 'is-indeterminate');
  };

  return {
    begin,
    update,
    restore,
    isActive: () => active,
  };
}
