import path from 'node:path';
import { ALL_SUPPORTED_EXTENSIONS } from '../../src/types/formats.ts';

const SAFE_LOCAL_ASSET_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.bmp', '.ico',
  '.md', '.markdown', '.mdown', '.mkd', '.txt', '.csv', '.tsv',
  '.json', '.yaml', '.yml', '.xml',
  '.mmd', '.mermaid', '.puml', '.plantuml', '.dot', '.gv',
  '.vega', '.vl', '.vega-lite', '.drawio', '.canvas', '.echarts', '.infographic',
]);

export function isWithinRoot(root: string, target: string, paths = path): boolean {
  const rel = paths.relative(root, target);
  return rel !== '' && !rel.startsWith('..' + paths.sep) && rel !== '..' && !paths.isAbsolute(rel);
}

export function hasHiddenPathSegment(targetRelativeToBoundary: string): boolean {
  const segments = targetRelativeToBoundary.split(/[\\/]/).filter(Boolean);
  return segments.some(seg => seg.startsWith('.') && seg !== '.github' && seg !== '.agents');
}

export function isAllowedAssetFile(file: string): boolean {
  const lower = file.toLowerCase();
  return SAFE_LOCAL_ASSET_EXTENSIONS.has(path.extname(lower)) || ALL_SUPPORTED_EXTENSIONS.some(ext => lower.endsWith(ext));
}
