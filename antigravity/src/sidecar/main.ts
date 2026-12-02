import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { confined } from '../shared/path-guard';
import { discover, remember } from '../shared/context-discovery';
import { register, lookup, snapshot, waitForChange, pinRevision } from './doc-registry';
import { rpc } from './rpc-handler';

const root = dirname(fileURLToPath(import.meta.url));
const mime: Record<string,string> = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css',
  '.json': 'application/json', '.xml': 'application/xml', '.png': 'image/png', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.gif': 'image/gif', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.avif': 'image/avif', '.woff2': 'font/woff2' };
const headers = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
type Result = { body: string | Buffer; status: number; contentType: string; headers: Record<string,string> };
type Params = Record<string, unknown>;
type Route = (p: Params, signal?: AbortSignal) => Result | Promise<Result>;
const contextAccess = randomUUID();
const routes = new Map<string, Route>();
function result(body: string | Buffer, contentType: string, status = 200): Result { return { body, contentType, status, headers }; }
const json = (value: unknown) => result(JSON.stringify(value), 'application/json');
function staticFiles(subdir: string) {
  for (const item of readdirSync(join(root, subdir), { withFileTypes: true })) {
    const rel = subdir + '/' + item.name;
    if (item.isDirectory()) staticFiles(rel);
    else if (item.isFile()) routes.set('GET /' + rel, () => result(readFileSync(join(root, rel)), mime[extname(rel)] || 'text/plain'));
  }
}
staticFiles('webview');
routes.set('GET /bootstrap.js', () => result(readFileSync(join(root, 'bootstrap.js')), mime['.js']));
routes.set('GET /api/context', p => {
  if (p.access !== contextAccess) return result('Forbidden', 'text/plain', 403);
  const pin = pinRevision();
  const context = discover(String(p.conversationId || ''));
  const docs = context.files.map(register);
  const active = context.pin && context.files.includes(context.pin.file) ? context.pin : null;
  return json({ docs, pin, pinnedId: active ? register(active.file).id : null, theme: active?.theme });
});
routes.set('GET /api/document', p => {
  const id = String(p.docId);
  if (p.open === '1') remember(lookup(id));
  return json(snapshot(id));
});
routes.set('GET /api/watch', async (p, signal) => json(await waitForChange(String(p.docId || ''), String(p.rev || ''), String(p.pin || ''),
  Number(p.waitMs ?? 12000), signal)));
routes.set('GET /api/doc-asset', p => {
  const file = confined(dirname(lookup(String(p.docId))), String(p.rel));
  const type = mime[extname(file).toLowerCase()];
  if (!type?.startsWith('image/')) return result('Unsupported asset', 'text/plain', 403);
  return { ...result(readFileSync(file), type), headers: { ...headers, 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" } };
});
routes.set('POST /api/rpc', async p => p.type === 'CONTEXT_ACCESS' ? json(contextAccess) : json(await rpc(String(p.type), String(p.docId || ''), (p.payload || {}) as Params)));
async function handle(handler: Route, p: Params, signal?: AbortSignal) {
  try { return await handler(p, signal); }
  catch (error) { return result(error instanceof Error ? error.message : 'Request failed', 'text/plain', 404); }
}
const page = () => readFileSync(join(root, 'index.html'), 'utf8');

async function standalone() {
  routes.set('GET /', () => result(page(), 'text/html'));
  routes.set('GET /preload.js', () => result('', mime['.js']));
  const server = createServer(async (req, res) => {
    const address = server.address();
    if (!address || typeof address === 'string') return;
    const host = '127.0.0.1:' + address.port;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host)
      || req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403).end(); return; }
    const url = new URL(req.url || '/', 'http://' + host);
    const handler = routes.get(req.method + ' ' + url.pathname);
    if (!handler) { res.writeHead(404).end(); return; }
    try {
      let params: Params = Object.fromEntries(url.searchParams);
      if (req.method === 'POST') {
        if (req.headers['content-type'] !== 'application/json') { res.writeHead(415).end(); return; }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const data of req) {
          bytes += data.length;
          if (bytes > 128 * 1024 * 1024) { res.writeHead(413).end(); return; }
          chunks.push(data);
        }
        params = JSON.parse(Buffer.concat(chunks).toString());
      }
      const abort = new AbortController();
      res.on('close', () => abort.abort());
      const response = await handle(handler, params, abort.signal);
      res.writeHead(response.status, { ...response.headers, 'Content-Type': response.contentType }).end(response.body);
    } catch { res.writeHead(400).end('Invalid request'); }
  });
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address !== 'string') console.log('http://127.0.0.1:' + address.port);
  });
}

async function main() {
  const sdk = process.argv.includes('--standalone') ? null : await import('sidecar_sdk').catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes("package 'sidecar_sdk'")) return null;
    throw error;
  });
  if (sdk) {
    const app = new sdk.SidecarApp();
    app.page('/', page);
    for (const [key, handler] of routes) {
      const [method, route] = key.split(' ');
      app.api(route, async params => {
        const response = await handle(handler, { conversationId: app.config.conversationId, ...params });
        return new sdk.Response(response.body, response);
      }, method);
    }
    app.run();
  } else await standalone();
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
