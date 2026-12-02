import type { PlatformAPI, ReadFileOptions } from '../../../src/types/platform';
import type { FileState } from '../../../src/types/core';
import { CacheService, RendererService, StorageService, createSettingsService } from '../../../src/services';
import { BaseDocumentService } from '../../../src/services/document-service';
import { IframeRenderHost } from '../../../src/renderers/host/iframe-render-host';
import { ServiceChannel } from '../../../src/messaging/channels/service-channel';
import { call, docId, request, transport } from './sidecar-transport';

const channel = new ServiceChannel(transport, { source: 'antigravity' });
const storage = new StorageService(channel);
const cache = new CacheService(channel);
const positions = new Map<string, FileState>();
const resource = {
  getURL: (path: string) => '/webview/' + path.replace(/^\/webview\//, ''),
  async fetch(path: string) {
    const url = new URL(resource.getURL(path), location.href);
    if (!url.pathname.startsWith('/webview/')) throw new Error('Invalid resource');
    return (await request(url.pathname)).text();
  },
};

class DocumentService extends BaseDocumentService {
  protected override _needsUriRewrite = true;
  relativeResourceUrl(path: string) {
    return '/api/doc-asset?' + new URLSearchParams({ docId, rel: decodeURIComponent(path.split('#')[0]) });
  }
  readRelativeFile(path: string, options?: ReadFileOptions) {
    return call<string>('READ_LOCAL_FILE', { path, binary: options?.binary });
  }
  readFile(path: string, options?: ReadFileOptions) {
    const url = new URL(path, location.href);
    if (url.pathname === '/api/doc-asset' && url.searchParams.get('docId') === docId) {
      return this.readRelativeFile(url.searchParams.get('rel') || '', options);
    }
    return this.readRelativeFile(path, options);
  }
}

export interface SavedExport { path: string; exportId: string }
export function createPlatform(onSave: (result: SavedExport) => void) {
  return {
    platform: 'antigravity' as const, storage, cache, resource, settings: createSettingsService(storage),
    document: new DocumentService(),
    renderer: new RendererService({ cache, createHost: () => new IframeRenderHost({
      source: 'antigravity-parent', fetchHtmlContent: () => resource.fetch('iframe-render.html'),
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
