import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE_MAX_ROOTS = 8;
const MAX_PERSISTED_CONTEXTS = 64;
const MAX_ACTIVITY_FILES = 64;
const OPENAPI_SNIFF_BYTES = 4096;

const SUPPORTED_EXTENSIONS = [
  '.slides.md', '.infographic', '.vega-lite', '.markdown', '.plantuml',
  '.mermaid', '.echarts', '.drawio', '.canvas', '.puml', '.vega',
  '.mmd', '.dot', '.md', '.gv',
];

const OPENAPI_YAML_HEADER_RE = /^(?:['"]?openapi['"]?[ \t]*:[ \t]*['"]?3\.\d+(?:\.\d+)*['"]?|['"]?swagger['"]?[ \t]*:[ \t]*['"]?2\.0['"]?)[ \t]*(?:#[^\n]*)?\r?$/m;

function resolveStateDir() {
  const env = process.env;
  const base = process.platform === 'darwin'
    ? path.join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32'
      ? env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
      : env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  const dir = env.DOCU_MD_STATE_DIR || path.join(base, 'docu-md-antigravity');
  if (!path.isAbsolute(dir)) return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) return null;
  if (process.platform !== 'win32' && (st.mode & 0o777) !== 0o700) {
    if (env.DOCU_MD_STATE_DIR) return null;
    chmodSync(dir, 0o700);
  }
  return dir;
}

function readJsonFile(filePath, fallback) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(dir, filename, value) {
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path.join(dir, filename));
  } finally {
    rmSync(temp, { force: true });
  }
}

function readOrCreateSecret(stateDir, name) {
  const secretPath = path.join(stateDir, name);
  try {
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  try {
    const raw = readFileSync(secretPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  } catch { /* fall through */ }
  const fresh = randomBytes(32);
  const temp = path.join(stateDir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, fresh.toString('hex'), { mode: 0o600, flag: 'wx' });
    renameSync(temp, secretPath);
  } finally {
    rmSync(temp, { force: true });
  }
  return fresh;
}

function expandHome(input) {
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(homedir(), input.slice(2));
  return input;
}

function resolveCandidatePath(raw, cwd) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let value = trimmed;
  if (value.startsWith('file:')) {
    try { value = fileURLToPath(value); } catch { return null; }
  } else {
    value = expandHome(value);
  }
  if (!path.isAbsolute(value)) {
    if (typeof cwd === 'string' && cwd.trim()) {
      value = path.resolve(expandHome(cwd.trim()), value);
    } else {
      return null;
    }
  }
  return value;
}

function canonicalExistingDir(raw, cwd) {
  const resolved = resolveCandidatePath(raw, cwd);
  if (!resolved) return null;
  try {
    const real = realpathSync(resolved);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function recordWorkspaces(stateDir, dirs) {
  if (!dirs.length) return;
  const uniqueNew = [...new Set(dirs)];
  const existingRaw = readJsonFile(path.join(stateDir, 'workspaces.json'), []);
  const existing = Array.isArray(existingRaw)
    ? existingRaw.filter(d => {
      if (typeof d !== 'string') return false;
      try { return statSync(d).isDirectory(); } catch { return false; }
    })
    : [];
  const newSet = new Set(uniqueNew);
  const next = [...uniqueNew, ...existing.filter(d => !newSet.has(d))].slice(0, WORKSPACE_MAX_ROOTS);
  if (next.length === existing.length && next.every((v, i) => v === existing[i])) return;
  writeJsonAtomic(stateDir, 'workspaces.json', next);
}

function recordArtifactDirectory(stateDir, dir) {
  if (!dir) return;
  const artifactHistory = path.join(stateDir, 'artifact-roots');
  mkdirSync(artifactHistory, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(dir).digest('hex');
  const file = path.join(artifactHistory, key);
  if (existsSync(file)) return;
  const temp = path.join(artifactHistory, `.${randomUUID()}`);
  try {
    writeFileSync(temp, dir, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function recordContext(stateDir, conversation, explicitDir) {
  if (!conversation && !explicitDir) return;
  if (explicitDir) recordArtifactDirectory(stateDir, explicitDir);
  const secret = readOrCreateSecret(stateDir, 'context-secret');
  const key = conversation ? `conversation:${conversation}` : `directory:${explicitDir}`;
  const contextId = createHmac('sha256', secret).update(key).digest('hex');
  const stored = readJsonFile(path.join(stateDir, 'contexts.json'), []);
  const list = Array.isArray(stored) ? stored : [];
  const existing = list.find(item => item && item.contextId === contextId);
  const artifactDirs = explicitDir
    ? [explicitDir]
    : (Array.isArray(existing?.artifactDirs)
      ? existing.artifactDirs.filter(d => typeof d === 'string' && d.trim())
      : []);
  if (
    existing
    && existing.conversation === conversation
    && existing.artifactDirs?.length === artifactDirs.length
    && existing.artifactDirs.every((v, i) => v === artifactDirs[i])
    && list[0]?.contextId === contextId
  ) {
    return;
  }
  const next = [
    { contextId, conversation, artifactDirs, updatedAt: Date.now() },
    ...list.filter(item => item && item.contextId !== contextId),
  ].slice(0, MAX_PERSISTED_CONTEXTS);
  writeJsonAtomic(stateDir, 'contexts.json', next);
}

function findGitRoot(startDir) {
  try {
    let dir = realpathSync(startDir);
    for (let i = 0; i < 20; i++) {
      if (existsSync(path.join(dir, '.git'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* ignore */ }
  return null;
}

function isWithinRoot(root, target) {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

function isLikelyArtifactFile(file, artifactDir) {
  if (artifactDir) {
    try {
      const realArtifact = realpathSync(artifactDir);
      if (file === realArtifact || isWithinRoot(realArtifact, file)) return true;
    } catch { /* artifact dir may not exist yet */ }
  }
  try {
    const gemini = realpathSync(path.join(homedir(), '.gemini'));
    if (isWithinRoot(gemini, file)) {
      const parts = path.relative(gemini, file).replace(/\\/g, '/').split('/');
      if (parts[1] === 'brain') return true;
    }
  } catch { /* ignore */ }
  return false;
}

function findJsonStringEnd(text, startQuoteIdx) {
  let escape = false;
  for (let i = startQuoteIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (escape) escape = false;
    else if (ch === '\\') escape = true;
    else if (ch === '"') return i;
  }
  return -1;
}

function hasOpenApiJsonHeader(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let i = 0;
  const len = text.length;
  while (i < len && /\s/.test(text[i])) i++;
  if (i >= len || text[i] !== '{') return false;
  let depth = 0;
  let inString = false;
  let escape = false;
  let expectKeyAtDepth1 = true;
  while (i < len) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth === 1 && ch === '{') expectKeyAtDepth1 = true;
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth <= 0) return false;
      i++;
      continue;
    }
    if (depth === 1) {
      if (ch === ',') {
        expectKeyAtDepth1 = true;
        i++;
        continue;
      }
      if (expectKeyAtDepth1 && ch === '"') {
        const keyEnd = findJsonStringEnd(text, i);
        if (keyEnd < 0) return false;
        const key = text.slice(i + 1, keyEnd);
        i = keyEnd + 1;
        while (i < len && /\s/.test(text[i])) i++;
        if (i < len && text[i] === ':') {
          i++;
          expectKeyAtDepth1 = false;
          while (i < len && /\s/.test(text[i])) i++;
          if ((key === 'openapi' || key === 'swagger') && i < len && text[i] === '"') {
            const valEnd = findJsonStringEnd(text, i);
            if (valEnd < 0) return false;
            const val = text.slice(i + 1, valEnd);
            if (key === 'openapi' && /^3\.\d+(?:\.\d+)*$/.test(val)) return true;
            if (key === 'swagger' && val === '2.0') return true;
            i = valEnd + 1;
          }
        }
        continue;
      }
    }
    if (ch === '"') inString = true;
    i++;
  }
  return false;
}

function isOpenApiDocument(file) {
  const yaml = /\.ya?ml$/i.test(file);
  const json = !yaml && /\.json$/i.test(file);
  if (!yaml && !json) return false;
  let fd;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.allocUnsafe(OPENAPI_SNIFF_BYTES);
    const bytesRead = readSync(fd, buf, 0, OPENAPI_SNIFF_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8');
    if (yaml) {
      const text = head.charCodeAt(0) === 0xfeff ? head.slice(1) : head;
      return OPENAPI_YAML_HEADER_RE.test(text);
    }
    return hasOpenApiJsonHeader(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function isSupportedDocument(file) {
  const lower = file.toLowerCase();
  if (SUPPORTED_EXTENSIONS.some(ext => lower.endsWith(ext))) return true;
  return isOpenApiDocument(file);
}

function extractToolTargetPath(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  let args = toolCall.args;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object') return null;
  return args.Path || args.path || args.TargetFile || args.file_path || null;
}

async function readStdin() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  return raw;
}

function pruneActivityDir(activityDir, maxFiles = MAX_ACTIVITY_FILES) {
  try {
    const names = readdirSync(activityDir).filter(name => name.endsWith('.json'));
    if (names.length <= maxFiles) return;
    const entries = names.map(name => {
      const full = path.join(activityDir, name);
      try { return { full, mtime: statSync(full).mtimeMs }; }
      catch { return null; }
    }).filter(Boolean).sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(maxFiles)) {
      rmSync(old.full, { force: true });
    }
  } catch { /* ignore */ }
}

function writeAgentActivity(stateDir, canonicalFile, conversationId) {
  const activityDir = path.join(stateDir, 'agent-activity');
  mkdirSync(activityDir, { recursive: true, mode: 0o700 });
  const filename = conversationId
    ? `conv-${createHash('sha256').update(conversationId).digest('hex')}.json`
    : 'global.json';
  const prev = readJsonFile(path.join(activityDir, filename), null);
  const prevAt = prev && typeof prev.at === 'number' && Number.isFinite(prev.at) ? prev.at : 0;
  const at = Math.max(Date.now(), prevAt + 1);
  writeJsonAtomic(activityDir, filename, {
    path: canonicalFile,
    conversationId,
    at,
  });
  pruneActivityDir(activityDir, MAX_ACTIVITY_FILES);
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) return;
  const input = JSON.parse(raw);
  if (!input || typeof input !== 'object') return;

  const stateDir = resolveStateDir();
  if (!stateDir) return;

  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? expandHome(input.cwd.trim()) : '';
  const conversationId = typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  const rawArtifactDir = typeof input.artifactDirectoryPath === 'string'
    ? input.artifactDirectoryPath.trim()
    : '';
  let artifactDirectoryPath = rawArtifactDir
    ? (resolveCandidatePath(rawArtifactDir, cwd) || expandHome(rawArtifactDir))
    : '';
  if (artifactDirectoryPath) {
    try {
      const real = realpathSync(artifactDirectoryPath);
      if (statSync(real).isDirectory()) artifactDirectoryPath = real;
    } catch { /* artifact dir may not exist yet on SessionStart */ }
  }
  const workspaceDirs = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.map(p => canonicalExistingDir(p, cwd)).filter(Boolean)
    : [];

  if (workspaceDirs.length) recordWorkspaces(stateDir, workspaceDirs);
  if (conversationId || artifactDirectoryPath) recordContext(stateDir, conversationId, artifactDirectoryPath);

  const eventName = typeof input.hookEventName === 'string'
    ? input.hookEventName
    : (input.toolCall ? 'PostToolUse' : 'SessionStart');

  if (eventName !== 'PostToolUse') return;
  if (typeof input.error === 'string' && input.error.trim()) return;

  const targetRaw = extractToolTargetPath(input.toolCall);
  const resolved = resolveCandidatePath(targetRaw, cwd);
  if (!resolved) return;

  let canonicalFile;
  try {
    canonicalFile = realpathSync(resolved);
    if (!statSync(canonicalFile).isFile()) return;
  } catch {
    return;
  }

  if (!isSupportedDocument(canonicalFile)) return;

  if (!isLikelyArtifactFile(canonicalFile, artifactDirectoryPath)) {
    const gitRoot = findGitRoot(path.dirname(canonicalFile));
    if (gitRoot && !workspaceDirs.includes(gitRoot)) {
      recordWorkspaces(stateDir, [gitRoot]);
    }
  }

  writeAgentActivity(stateDir, canonicalFile, conversationId);
}

try {
  await main();
} catch {
  // Hooks must never fail or block the agent loop.
} finally {
  process.stdout.write('{}\n');
}
