import type { ColorScheme, LayoutScheme } from '../../../../src/types/theme';
import { fetchJSON } from '../../../../src/utils/fetch-utils';
import Localization from '../../../../src/utils/localization';
import themeManager from '../../../../src/utils/theme-manager';

/** Layout schemes store font sizes in pt — convert to CSS px before scaling. */
function previewFontSize(ptSize: string, scale: number): number {
  return parseFloat(themeManager.ptToPx(ptSize)) * scale;
}

async function loadPreviews() {
  const themes = await themeManager.getAvailableThemes();
  // Presets share palettes and layouts. Read each asset once without activating a theme.
  const colors = new Map<string, Promise<ColorScheme>>();
  const layouts = new Map<string, Promise<LayoutScheme>>();
  return Promise.all(themes.map(async (theme) => {
    const { colorScheme, layoutScheme } = theme;
    if (!colors.has(colorScheme)) colors.set(colorScheme, fetchJSON(`themes/color-schemes/${colorScheme}.json`));
    if (!layouts.has(layoutScheme)) layouts.set(layoutScheme, fetchJSON(`themes/layout-schemes/${layoutScheme}.json`));
    const [color, layout] = await Promise.all([colors.get(colorScheme)!, layouts.get(layoutScheme)!]);
    return { theme, color, layout };
  }));
}

export function setupThemePicker(onSetTheme: (id: string) => Promise<void>): void {
  const trigger = document.getElementById('theme-btn')!;
  const picker = document.getElementById('theme-picker')!;
  let previews: ReturnType<typeof loadPreviews> | undefined;

  picker.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    const rect = trigger.getBoundingClientRect();
    picker.style.top = `${rect.bottom + 6}px`;
    picker.style.setProperty('--anchor-center', `${rect.left + rect.width / 2}px`);
  });

  async function renderThemeRows(): Promise<void> {
    if (!picker.matches(':popover-open')) return;
    const chinese = Localization.getLocale().startsWith('zh');
    const current = themeManager.getCurrentTheme()?.id;
    previews ??= loadPreviews();
    let entries: Awaited<ReturnType<typeof loadPreviews>>;
    try {
      entries = await previews;
    } catch (error) {
      // Never cache a rejected load — reopening the picker should retry.
      previews = undefined;
      throw error;
    }
    if (!picker.matches(':popover-open')) return;
    const rows = entries.map(({ theme, color, layout }) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.theme = theme.id;
      row.setAttribute('aria-pressed', String(theme.id === current));
      row.title = (chinese ? theme.description : theme.description_en) || '';
      row.innerHTML = `<span class="theme-sample" aria-hidden="true">
        <b>Aa ${chinese ? '标题' : 'Title'}</b><span>• ${chinese ? '正文示例' : 'Body text'}</span>
      </span><span class="theme-name"></span><small></small>`;
      row.querySelector('.theme-name')!.textContent = chinese ? theme.name : theme.name_en || theme.name;
      row.querySelector('small')!.textContent = `${layout.body.fontSize} · ${layout.body.lineHeight}×`;
      const sample = row.querySelector<HTMLElement>('.theme-sample')!;
      const { headings, body } = theme.fontScheme;
      const h1 = layout.headings.h1;
      Object.assign(sample.style, {
        background: color.background.page || '#fff',
        color: color.text.primary,
        fontFamily: themeManager.buildFontFamily(body.fontFamily),
        fontSize: `${previewFontSize(layout.body.fontSize, 0.8)}px`,
        lineHeight: String(layout.body.lineHeight),
      });
      sample.style.setProperty('--sample-link', color.accent.link);
      Object.assign(sample.querySelector('b')!.style, {
        fontFamily: themeManager.buildFontFamily(headings.h1?.fontFamily || headings.fontFamily || body.fontFamily),
        fontWeight: headings.h1?.fontWeight || headings.fontWeight || 'bold',
        fontSize: `${Math.min(19, previewFontSize(h1.fontSize, 0.8))}px`,
        textAlign: h1.alignment || 'left',
        color: color.headings?.h1 || color.text.primary,
        marginBottom: `${parseFloat(h1.spacingAfter) * 0.35}px`,
      });
      row.onclick = () => {
        picker.hidePopover();
        void onSetTheme(theme.id);
      };
      return row;
    });
    picker.replaceChildren(...rows);
    picker.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }

  picker.addEventListener('toggle', () => {
    void renderThemeRows().catch((error) => {
      console.warn('[ThemePicker] failed to load theme previews:', error);
    });
  });
}
