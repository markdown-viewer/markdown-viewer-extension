import type { PlatformAPI, ReadFileOptions } from '../../../src/types/platform';
import type { SettingKey, SettingTypes } from '../../../src/types/settings';
import type { FileState } from '../../../src/types/core';
import { CacheService, RendererService, StorageService, SettingsService } from '../../../src/services';
import { BaseDocumentService } from '../../../src/services/document-service';
import { IframeRenderHost } from '../../../src/renderers/host/iframe-render-host';
import { ServiceChannel } from '../../../src/messaging/channels/service-channel';
import { call, docId, request, transport } from './sidecar-transport';

const channel = new ServiceChannel(transport, { source: 'antigravity' });
const storage = new StorageService(channel);
const cache = new CacheService(channel);
class SidecarSettings extends SettingsService {
  protected override writeSetting<K extends SettingKey>(key: K, value: SettingTypes[K]) {
    return call<void>('SAVE_SETTING', { key, value });
  }
}
const positions = new Map<string, FileState>();
const resource = {
  getURL: (path: string) => '/webview/' + path.replace(/^\/webview\//, ''),
  async fetch(path: string) {
    const url = new URL(resource.getURL(path), location.href);
    if (!url.pathname.startsWith('/webview/')) throw new Error('Invalid resource');
    return (await request(url.pathname)).text();
  },
};

// Decode the URL path once, before passing a filesystem name to the sidecar.
export function relativeFilePath(href: string) {
  const path = href.split(/[?#]/, 1)[0];
  try { return decodeURIComponent(path); } catch { return path; }
}

class DocumentService extends BaseDocumentService {
  protected override _needsUriRewrite = true;
  relativeResourceUrl(path: string) {
    const hash = path.indexOf('#');
    return '/api/doc-asset?' + new URLSearchParams({ docId, rel: relativeFilePath(path) })
      + (hash < 0 ? '' : path.slice(hash));
  }
  readRelativeFile(path: string, options?: ReadFileOptions) {
    return call<string>('READ_LOCAL_FILE', { path: relativeFilePath(path), binary: options?.binary });
  }
  readFile(path: string, options?: ReadFileOptions) {
    const url = new URL(path, location.href);
    if (url.pathname === '/api/doc-asset' && url.searchParams.get('docId') === docId) {
      return call<string>('READ_LOCAL_FILE', { path: url.searchParams.get('rel'), binary: options?.binary });
    }
    return this.readRelativeFile(path, options);
  }
}

export interface SavedExport { path: string; exportId: string }
export function createPlatform(onSave: (result: SavedExport) => void) {
  return {
    platform: 'antigravity' as const, storage, cache, resource, settings: new SidecarSettings({ storage }),
    document: new DocumentService(),
    renderer: new RendererService({ cache, createHost: () => new IframeRenderHost({
      source: 'antigravity-parent', nonce: window.VSCODE_NONCE, fetchHtmlContent: () => resource.fetch('iframe-render.html'),
      serviceRequestHandler: async (type, payload) => {
        if (type !== 'FETCH_RESOURCE') throw new Error('Unknown renderer request');
        return resource.fetch((payload as {path: string}).path);
      },
    }) }),
    i18n: { getUILanguage: () => navigator.language, translate: () => '' },
    fileState: { async get(key: string) { return positions.get(key) || {}; },
      set(key: string, value: FileState) { positions.set(key, { ...positions.get(key), ...value }); },
      async clear(key: string) { positions.delete(key); } },
    file: { async download(blob: Blob | string, filename: string) {
      const data = typeof blob === 'string' ? blob : await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      onSave(await call<SavedExport>('SAVE_EXPORT', { format: filename.split('.').pop(), data }));
    } },
    message: { async send(msg) { return call(String(msg.type), msg.payload); }, addListener() {} },
  } satisfies PlatformAPI;
}
