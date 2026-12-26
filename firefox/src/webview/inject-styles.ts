/**
 * Firefox counterpart of chrome/src/webview/inject-styles.ts.
 *
 * Inject ui/styles.css as a real <style> element on content-script-hosted
 * pages. browser.scripting.insertCSS (USER origin) never appears in
 * document.styleSheets, so the export CSS collectors cannot enumerate it
 * and exported HTML/EPUB would lose the shared content stylesheet.
 *
 * FOUC is handled by the document_start preload style.
 */

// Firefox WebExtension API — available as a global in content scripts.
declare const browser: {
  runtime: {
    getURL: (path: string) => string;
  };
};

function injectContentStyles(): void {
  if (document.getElementById('mv-content-styles')) {
    return;
  }
  void (async () => {
    try {
      const css = await fetch(browser.runtime.getURL('/ui/styles.css')).then((r) => {
        if (!r.ok) throw new Error(`Unable to fetch ui/styles.css (${r.status})`);
        return r.text();
      });
      const style = document.createElement('style');
      style.id = 'mv-content-styles';
      style.textContent = css;
      document.head.appendChild(style);
    } catch {
      // Keep the previous behavior rather than breaking the page.
    }
  })();
}

/**
 * Inject the preview-only webfont stylesheet (see chrome counterpart).
 * Separate <style id="mv-preview-fonts"> keeps it out of export collection.
 */
function injectPreviewFontStyles(): void {
  if (document.getElementById('mv-preview-fonts')) {
    return;
  }
  void (async () => {
    try {
      const css = await fetch(browser.runtime.getURL('/ui/preview-fonts.css')).then((r) => {
        if (!r.ok) throw new Error(`Unable to fetch ui/preview-fonts.css (${r.status})`);
        return r.text();
      });
      if (!css.includes('@font-face')) {
        return;
      }
      const style = document.createElement('style');
      style.id = 'mv-preview-fonts';
      style.textContent = css;
      (document.head || document.documentElement).appendChild(style);
    } catch {
      // Preview falls back to system fonts when the webfont is unavailable.
    }
  })();
}

injectPreviewFontStyles();
injectContentStyles();

export {};
