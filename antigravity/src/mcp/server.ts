import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import { statSync } from 'node:fs';
import { absolute, documentPath, exportFormats, checkFormat } from '../shared/path-guard';
import { remember } from '../shared/context-discovery';
import { writeState } from '../shared/state-store';
import { reveal } from '../shared/reveal-file';
import { exportHeadless, themeFor, themes } from '../shared/cli-runner';
import pkg from '../../../package.json';

const file_path = { type: 'string', description: 'Absolute local path or file URI of the source document.' };
const theme = { type: 'string', enum: themes };
const tools = [
  { name: 'docu_pin_preview', description: 'Open a document in the docu.md auxiliary pane.',
    inputSchema: { type: 'object', properties: { file_path, theme, conversation_id: { type: 'string' } }, required: ['file_path'], additionalProperties: false } },
  { name: 'docu_export', description: 'Export a local document and return the resulting file paths.',
    inputSchema: { type: 'object', properties: { file_path, theme, formats: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: exportFormats } },
      output_dir: { type: 'string' }, reveal: { type: 'boolean' } }, required: ['file_path'], additionalProperties: false } },
];

async function callTool(name: string, args: Record<string, unknown>) {
  const tool = tools.find(tool => tool.name === name)!;
  if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.file_path !== 'string'
    || Object.keys(args).some(key => !Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, key))) throw new Error('Invalid tool arguments');
  if (args.theme !== undefined && typeof args.theme !== 'string') throw new Error('Invalid theme');
  const file = documentPath(args.file_path);
  if (name === 'docu_pin_preview') {
    if (args.theme !== undefined) themeFor(args.theme);
    if (args.conversation_id !== undefined && typeof args.conversation_id !== 'string') throw new Error('Invalid conversation ID');
    writeState('pinned-target', { file, theme: args.theme, conversation: args.conversation_id, at: Date.now() });
    return '[docu.md Preview](sidecar://docu-md/viewer/)';
  }
  const selected = themeFor(args.theme);
  const formats = args.formats === undefined ? ['docx'] : args.formats;
  if (!Array.isArray(formats) || !formats.length || formats.length > 4) throw new Error('Expected one to four export formats');
  const requested = formats.map(checkFormat);
  if (new Set(requested).size !== requested.length) throw new Error('Duplicate export format');
  if (args.reveal !== undefined && typeof args.reveal !== 'boolean') throw new Error('Invalid reveal flag');
  if (args.output_dir !== undefined && typeof args.output_dir !== 'string') throw new Error('Invalid output directory');
  const out = args.output_dir === undefined ? dirname(file) : absolute(args.output_dir);
  if (!statSync(out).isDirectory()) throw new Error('Output directory must exist');
  const paths: string[] = [];
  try {
    for (const format of requested) paths.push(await exportHeadless(file, out, format, selected));
    remember(file);
    if (args.reveal) await reveal(paths[0]);
  } catch (error) { throw new Error([...paths, String(error)].join('\n')); }
  return paths.join('\n');
}

function reply(message: unknown) { process.stdout.write(JSON.stringify(message) + '\n'); }
async function main() {
  let exports = Promise.resolve();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      reply({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } });
      continue;
    }
    if (msg.id === undefined) continue;
    const base = { jsonrpc: '2.0', id: msg.id };
    switch (msg.method) {
      case 'initialize':
        reply({ ...base, result: { protocolVersion: ['2024-11-05','2025-03-26','2025-06-18','2025-11-25'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-11-25',
          capabilities: { tools: {} }, serverInfo: { name: 'docu-md', version: pkg.version } } });
        break;
      case 'ping': reply({ ...base, result: {} }); break;
      case 'tools/list': reply({ ...base, result: { tools } }); break;
      case 'tools/call': {
        if (!tools.some(tool => tool.name === msg.params?.name)) {
          reply({ ...base, error: { code: -32602, message: 'Unknown tool' } });
          break;
        }
        const invoke = async () => {
          try {
            const text = await callTool(msg.params.name, msg.params.arguments);
            reply({ ...base, result: { content: [{ type: 'text', text }] } });
          } catch (error) { reply({ ...base, result: { isError: true, content: [{ type: 'text', text: String(error) }] } }); }
        };
        // Keep expensive CLI jobs serial while still accepting pins and pings.
        if (msg.params.name === 'docu_export') exports = exports.then(invoke);
        else await invoke();
        break;
      }
      default: reply({ ...base, error: { code: -32601, message: 'Method not found' } });
    }
  }
  await exports;
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
