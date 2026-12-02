declare module 'sidecar_sdk' {
  export class SidecarApp {
    config: { conversationId?: string };
    page(route: string, handler: () => string): void;
    api(route: string, handler: (params: Record<string, unknown>) => unknown, method: string): void;
    run(): void;
  }
  export class Response {
    constructor(body: string | Buffer, options: { status: number; contentType: string; headers?: Record<string, string> });
  }
}
interface Window {
  sidecar?: {
    conversationId?: string;
    fetch: typeof fetch;
    ui?: { toggleAuxPane: (view: { tabType: 'fileView'; uri: string }) => void };
  };
}
