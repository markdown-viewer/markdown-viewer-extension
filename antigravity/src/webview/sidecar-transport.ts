import type { MessageTransport } from '../../../src/messaging/transports/transport';

export class SidecarError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function request(url: string, options?: RequestInit) {
  const response = window.sidecar?.fetch ? await window.sidecar.fetch(url, options) : await fetch(url, options);
  if (!response.ok) throw new SidecarError(response.status, await response.text() || response.statusText);
  return response;
}

export let docId = '';
export function selectDocument(id: string) { docId = id; }

export async function call<T>(type: string, payload: unknown = {}): Promise<T> {
  const response = await request('/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, payload, docId }) });
  return response.json();
}

export const transport: MessageTransport = {
  async send(raw) {
    const { id, type, payload } = raw as { id: string; type: string; payload: unknown };
    try {
      const data = await call(type, payload);
      return { type: 'RESPONSE', requestId: id, ok: true, data };
    } catch (error) {
      return { type: 'RESPONSE', requestId: id, ok: false, error: { message: String(error) } };
    }
  },
  onMessage: () => () => {},
};
