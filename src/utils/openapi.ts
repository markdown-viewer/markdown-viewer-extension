import { stripUrlQueryAndHash } from './document-url';
import { parse } from 'yaml';

/**
 * Is this path spelled as a YAML document? `.ya?ml` is not a registered format
 * (OpenAPI is a document capability), so its extension is decided here and in
 * the hosts that offer a preview for it.
 */
export function isYamlFilePath(path: string): boolean {
  return /\.ya?ml$/i.test(stripUrlQueryAndHash(path));
}

export function isJsonFilePath(path: string): boolean {
  return /\.json$/i.test(stripUrlQueryAndHash(path));
}

export function isOpenapiJsonFilePath(path: string): boolean {
  return /\.openapi\.json$/i.test(stripUrlQueryAndHash(path));
}

function isOpenapiSpecObject(spec: unknown): boolean {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
  const obj = spec as { openapi?: unknown; swagger?: unknown };
  return (typeof obj.openapi === 'string' && /^3\.\d+(?:\.\d+)?$/.test(obj.openapi))
    || obj.swagger === '2.0';
}

export function isOpenapiSource(content: string): boolean {
  try {
    return isOpenapiSpecObject(parse(content));
  } catch {
    return false;
  }
}

export function isOpenapiJsonSource(content: string): boolean {
  try {
    const cleaned = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
    return isOpenapiSpecObject(JSON.parse(cleaned));
  } catch {
    return false;
  }
}

export function isOpenapiFile(content: string, path: string): boolean {
  if (isYamlFilePath(path)) return isOpenapiSource(content);
  if (isJsonFilePath(path)) return isOpenapiJsonSource(content);
  return false;
}
