/**
 * VS Code Webview Entry Point
 *
 * Thin host adapter that wires VS Code webview globals, DOM containers, and
 * bridge services into the shared panel controller (`src/core/viewer/panel-controller.ts`).
 */

import { platform, vscodeBridge } from './api-impl';
import type { FontConfigFile, ThemeRegistry } from '../../../src/utils/theme-manager';
import { initializePanel, type PanelController } from '../../../src/core/viewer/panel-controller';

declare global {
  var VSCODE_WEBVIEW_BASE_URI: string;
  var VSCODE_NONCE: string;
  var VSCODE_CONFIG: Record<string, unknown>;
  var VSCODE_THEME_BOOTSTRAP: {
    fontConfig?: FontConfigFile | null;
    registry?: ThemeRegistry | null;
  };

  interface Window {
    setZoom: (zoom: number) => void;
    exportDocx: () => void;
    openSearch: () => void;
    closeSearch: () => void;
  }
}

let controller: PanelController | null = null;

window.setZoom = (zoom: number) => {
  controller?.setZoom(zoom);
};

window.exportDocx = () => {
  void controller?.exportDocx();
};

window.openSearch = () => {
  controller?.showSearch();
};

window.closeSearch = () => {
  controller?.closeSearch();
};

async function start(): Promise<void> {
  try {
    platform.fileState.setBridge(vscodeBridge);

    if (window.VSCODE_WEBVIEW_BASE_URI) {
      platform.setResourceBaseUri(window.VSCODE_WEBVIEW_BASE_URI);
    }

    controller = await initializePanel(platform, vscodeBridge, {
      init: () => platform.init(),
      containers: {
        root: document.getElementById('vscode-root'),
        contentArea: document.getElementById('vscode-content'),
        wrapper: document.getElementById('markdown-wrapper'),
        page: document.getElementById('markdown-page'),
        content: document.getElementById('markdown-content'),
      },
      initialConfig: window.VSCODE_CONFIG,
      themeBootstrap: window.VSCODE_THEME_BOOTSTRAP,
      cspNonce: window.VSCODE_NONCE,
      setHostLine: (key, line) => platform.fileState.setScrollLineFromHost(key, line),
    });
  } catch (error) {
    console.error('[VSCode Webview] Init failed:', error);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void start();
  });
} else {
  void start();
}
