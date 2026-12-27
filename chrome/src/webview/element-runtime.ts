// Register markdown-viewer custom element for HTML pages.
// This script only exposes element capabilities and does not replace page content.

import type { PluginRenderer } from '../../../src/types/index';
import { attachMarkdownViewerElementRuntime, bindThemeSyncFromSettingsBroadcast, type MarkdownViewerElementFactoryOptions } from '../../../src/integration/element';
import { initializeViewerCore } from '../../../src/core/viewer/viewer-bootstrap';
import { createDiagramCodeBlockScanner, type DiagramCodeBlockScanner } from '../../../src/integration/host-page/code-block-scanner';
import { platform } from './index';

export async function initializeElementRuntime(): Promise<PluginRenderer> {
  const options = await initializeViewerCore(platform);
  const controllers = new Map<HTMLElement, ReturnType<typeof attachMarkdownViewerElementRuntime>>();
  const DISCONNECT_GRACE_MS = 1000;
  const cleanupTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  const cancelCleanup = (element: HTMLElement): void => {
    const timer = cleanupTimers.get(element);
    if (timer !== undefined) {
      clearTimeout(timer);
      cleanupTimers.delete(element);
    }
  };

  const scheduleCleanup = (element: HTMLElement): void => {
    cancelCleanup(element);
    if (!controllers.has(element)) return;
    const timer = setTimeout(() => {
      cleanupTimers.delete(element);
      if (element.isConnected) return;
      const controller = controllers.get(element);
      controllers.delete(element);
      controller?.destroy();
      element.removeAttribute('data-mv-ready');
    }, DISCONNECT_GRACE_MS);
    cleanupTimers.set(element, timer);
  };

  const attachIfNeeded = (element: HTMLElement): void => {
    const existing = controllers.get(element);
    if (existing) {
      cancelCleanup(element);
      // Reconnected element: re-resolve/rebind the scroll container and catch
      // up on any missed theme change without re-rendering the DOM it has.
      existing.refreshScrollContainer();
      existing.refreshTheme();
      return;
    }
    cancelCleanup(element);
    controllers.set(element, attachMarkdownViewerElementRuntime(element, options));
    // Signal the MAIN-world proxy that this element's runtime is attached, so
    // render()/scrollToAnchor() calls made before attachment (same-tick
    // insertion, SPA frameworks) flush their queued requests instead of
    // hanging forever on a response that never comes.
    element.setAttribute('data-mv-ready', '1');
  };
  bindThemeSyncFromSettingsBroadcast(platform, controllers);

  document.querySelectorAll('markdown-viewer').forEach((element) => {
    attachIfNeeded(element as HTMLElement);
  });

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      mutation.removedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        if (node.matches('markdown-viewer')) {
          controllers.get(node)?.refreshScrollContainer();
          scheduleCleanup(node);
        }
        node.querySelectorAll?.('markdown-viewer').forEach((element) => {
          const el = element as HTMLElement;
          controllers.get(el)?.refreshScrollContainer();
          scheduleCleanup(el);
        });
      });
      mutation.addedNodes.forEach((node) => {
        if (!(node instanceof HTMLElement)) return;
        if (node.matches('markdown-viewer')) {
          attachIfNeeded(node);
        }
        node.querySelectorAll?.('markdown-viewer').forEach((element) => {
          attachIfNeeded(element as HTMLElement);
        });
      });
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });

  // Scan for diagram code blocks (PlantUML, Mermaid, Vega, DOT, etc.) on the
  // host page and render them via the offscreen pipeline. The scanner is
  // idempotent — if no diagram blocks are present, it does nothing.
  const diagramScanner: DiagramCodeBlockScanner = createDiagramCodeBlockScanner({
    renderer: options.renderer,
    setThemeConfig: (config) => {
      // The scanner only knows the page's color scheme (light/dark) and runs
      // its theme watcher on <html> class changes — which loadAndApplyTheme
      // triggers when it toggles the dark/light classes. Merge the scanner's
      // config into the theme config instead of replacing it: an overwrite
      // drops fontFamily/fontSize/diagramStyle, so diagrams fall back to the
      // renderer defaults ('SimSun', ...) instead of following the theme font
      // — charts rendered 宋体 under a 仿宋 theme.
      const current = platform.renderer.getThemeConfig?.() ?? null;
      platform.renderer.setThemeConfig(current ? { ...current, ...config } : config);
    },
  });
  diagramScanner.scan();

  return options.renderer;
}
