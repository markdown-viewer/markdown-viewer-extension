import { initializePanel, panelActions } from '../../../vscode/src/webview/main';
import Localization from '../../../src/utils/localization';
import { createExportMenu } from '../../../src/ui/export-menu';
import { DEFAULT_SETTINGS, type SettingKey } from '../../../src/config/settings.generated';
import { createPlatform, relativeFilePath, type SavedExport } from './api-impl';
import { call, docId, request, selectDocument, SidecarError } from './sidecar-transport';

interface DocumentItem { id: string; name: string; uri: string }
interface Context { docs: DocumentItem[]; pin: string; pinnedId?: string; theme?: string }
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = element('status');
const selector = element<HTMLSelectElement>('documents');
let docs: DocumentItem[] = [];
let rev = '';
let pin = '';
let conversation = '';
let access = '';
let watch: AbortController | undefined;
let revision = 0;
let watchSequence = 0;
let queue: Promise<void> = Promise.resolve();
const visible = () => innerWidth > 0 && innerHeight > 0 && !document.hidden;
const currentConversation = () => window.sidecar?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
const translate = (key: string) => Localization.translate(key);
function report(error: unknown) { status.textContent = String(error); }
function saved(result: SavedExport) {
  const link = document.createElement('button');
  link.textContent = result.path;
  link.onclick = () => { void call('REVEAL', { exportId: result.exportId }).catch(report); };
  status.replaceChildren(link);
}
const platform = createPlatform(saved);
function labels() {
  for (const item of document.querySelectorAll<HTMLElement>('[data-i18n]')) item.textContent = translate(item.dataset.i18n!);
  selector.ariaLabel = translate('workspace_select_file');
}

async function render(doc: DocumentItem, open: boolean) {
  const data = await (await request('/api/document?' + new URLSearchParams({ docId: doc.id, open: open ? '1' : '0' }))).json();
  selectDocument(doc.id);
  selector.value = doc.id;
  const args = { content: data.content, documentKey: doc.id, filename: doc.name, documentBaseUri: '/api/doc-asset' };
  if (open) await panelActions.open(args);
  else await panelActions.update(args);
  rev = data.rev;
}
async function refresh(prefer?: string) {
  const conv = currentConversation();
  const previous = docs.find(doc => doc.id === docId)?.uri;
  const load = () => request('/api/context?' + new URLSearchParams({ conversationId: conv, access }));
  if (!access) access = await call<string>('CONTEXT_ACCESS');
  let response;
  try { response = await load(); } catch (error) {
    if (!(error instanceof SidecarError) || error.status !== 409) throw error;
    access = await call<string>('CONTEXT_ACCESS');
    response = await load();
  }
  const context: Context = await response.json();
  const newPin = context.pin !== pin || conv !== conversation || !docId;
  const changed = docs.length !== context.docs.length || docs.some((doc, i) => doc.id !== context.docs[i].id);
  docs = context.docs;
  if (changed) selector.replaceChildren(...docs.map(doc => { const option = new Option(doc.name, doc.id); option.title = doc.uri; return option; }));
  const target = docs.find(d => d.id === prefer) || docs.find(d => newPin && d.id === context.pinnedId)
    || docs.find(d => conv === conversation && d.uri === previous) || docs[0];
  if (target) {
    if (target.id !== docId) { status.replaceChildren(); await render(target, true); }
    selector.value = target.id;
    if (newPin && context.theme && target.id === context.pinnedId) await panelActions.theme(context.theme);
  } else {
    if (docId) {
      selectDocument('');
      rev = '';
      await panelActions.open({ filename: '', content: '' });
    }
    status.textContent = translate('no_file_opened');
  }
  element<HTMLButtonElement>('export').disabled = !target;
  element<HTMLButtonElement>('source').disabled = !target || !window.sidecar?.ui;
  pin = context.pin;
  conversation = conv;
}

function enqueue(action: () => Promise<void>) {
  revision++;
  watch?.abort();
  const generation = revision;
  queue = queue.then(action).catch(report).then(() => {
    if (generation === revision && visible()) void poll(generation);
  });
}
async function poll(generation: number) {
  while (visible() && generation === revision) {
    watch = new AbortController();
    const controller = watch;
    const watchId = String(++watchSequence);
    const session = access;
    const cancel = () => { void call('CANCEL_WATCH', { access: session, watchId }).catch(() => {}); };
    if (window.sidecar?.fetch) controller.signal.addEventListener('abort', cancel, { once: true });
    try {
      const url = '/api/watch?' + new URLSearchParams({ docId, rev, pin, access, watchId, waitMs: '12000' });
      const next = await (await request(url, { signal: watch.signal })).json();
      if (!visible() || generation !== revision) return;
      if (next.pin !== pin || conversation !== currentConversation() || (docId && !next.rev)) {
        enqueue(() => refresh());
        return;
      }
      if (docId && next.rev !== rev) {
        const doc = docs.find(d => d.id === docId)!;
        enqueue(() => render(doc, false));
        return;
      }
      if (next.contextChanged) { enqueue(() => refresh()); return; }
    } catch (error) {
      if (generation !== revision) return;
      if (error instanceof SidecarError && error.status === 409) { enqueue(() => refresh()); return; }
      report(error);
      await new Promise(done => setTimeout(done, 1000));
    } finally {
      controller.signal.removeEventListener('abort', cancel);
    }
  }
}

async function start() {
  const settings = await platform.settings.getAll();
  window.VSCODE_CONFIG = { ...settings, locale: settings.preferredLocale };
  window.VSCODE_WEBVIEW_BASE_URI = '/webview';
  window.VSCODE_NONCE = element<HTMLScriptElement>('panel-bootstrap').nonce || '';
  await initializePanel(platform, {
    sendRequest: call,
    addListener: () => () => {},
    async postMessage(type, payload) {
      const p = payload as {key: SettingKey | 'locale'; value: never; success: boolean; error: string; path: string; fragment?: string};
      if (type === 'OPEN_URL') {
        const url = new URL((payload as { url: string }).url, location.href);
        if (['http:', 'https:', 'mailto:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer');
      } else if (type === 'SAVE_SETTING') {
        const key = p.key === 'locale' ? 'preferredLocale' : p.key;
        if (key in DEFAULT_SETTINGS) await platform.settings.set(key, p.value).then(labels).catch(report);
      } else if (type.endsWith('_RESULT') && !p.success) report(p.error);
      else if (type === 'OPEN_RELATIVE_FILE') enqueue(async () => {
        const doc = await call<DocumentItem>('OPEN_RELATIVE', { path: relativeFilePath(p.path) });
        await refresh(doc.id);
        if (p.fragment) document.getElementById(p.fragment)?.scrollIntoView();
      });
    },
  }, {
    init: () => platform.cache.init(),
    onDownload: file => { void call<SavedExport>('DOWNLOAD_FILE', file).then(saved).catch(report); },
  });
  labels();
  element('context').hidden = false;
  selector.onchange = () => { const id = selector.value; enqueue(() => refresh(id)); };
  const form = element<HTMLFormElement>('path-form');
  const input = element<HTMLInputElement>('path');
  for (const id of ['open','folder']) element(id).onclick = () => {
    const label = element(id).textContent!;
    form.hidden = false;
    form.dataset.mode = id;
    input.ariaLabel = label;
    element('submit-path').textContent = label;
    input.focus();
  };
  form.onsubmit = event => {
    event.preventDefault();
    const path = input.value.trim();
    const folder = form.dataset.mode === 'folder';
    enqueue(async () => {
      const doc = await call<DocumentItem | null>(folder ? 'ADD_WATCH_DIR' : 'OPEN_PATH', { path });
      await refresh(doc?.id);
      input.value = '';
      form.hidden = true;
    });
  };
  element('source').onclick = () => {
    const doc = docs.find(d => d.id === docId);
    if (doc) window.sidecar?.ui?.toggleAuxPane({ tabType: 'fileView', uri: doc.uri });
  };
  element('settings').onclick = panelActions.settings;
  element('search').onclick = panelActions.search;
  const menu = createExportMenu({ translate, onExportDocx: () => enqueue(panelActions.docx),
    onExportHtml: () => enqueue(panelActions.html), onExportEpub: () => enqueue(panelActions.epub),
    onPrint: () => enqueue(async () => saved(await call<SavedExport>('EXPORT_PDF'))) });
  element('export').onclick = () => menu.showAtAnchor(element('export'));
  let shown = visible();
  function visibility() {
    if (shown === visible()) return;
    shown = visible();
    if (!shown) closeContext();
    enqueue(async () => { if (shown) await refresh(); });
  }
  function closeContext() {
    const session = access;
    access = '';
    if (session) void call('CLOSE_CONTEXT', { access: session }).catch(() => {});
  }
  window.addEventListener('pagehide', closeContext);
  new ResizeObserver(visibility).observe(document.documentElement);
  document.addEventListener('visibilitychange', visibility);
  enqueue(() => refresh());
}
void start().catch(report);
