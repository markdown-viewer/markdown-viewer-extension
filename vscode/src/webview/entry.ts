import { platform, vscodeBridge } from './api-impl';
import { initializePanel } from './main';

function start() {
  platform.fileState.setBridge(vscodeBridge);
  if (window.VSCODE_WEBVIEW_BASE_URI) platform.setResourceBaseUri(window.VSCODE_WEBVIEW_BASE_URI);
  void initializePanel(platform, vscodeBridge, {
    init: () => platform.init(),
    setHostLine: (key, line) => platform.fileState.setScrollLineFromHost(key, line),
  }).catch(error => console.error('[VSCode Webview] Init failed:', error));
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
else start();
