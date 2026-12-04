import { basename, dirname, join, relative } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isWithinRoot } from '../../../src/utils/local-asset-path';
import { createHash, randomUUID } from 'node:crypto';
import { absolute, documentPath, findGitRoot, supported } from './path-guard';
import { stateDir, readState, writeState } from './state-store';

export type DocumentGroup = 'artifact' | 'workspace' | 'watched' | 'recent';
export interface DiscoveredDocument {
  file: string;
  detail: string;
  group: DocumentGroup;
}

const IGNORED_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor',
  '__pycache__', '.venv', 'venv', 'Pods', 'DerivedData', 'test-results',
  '.git', '.hg', '.svn', '.next', '.nuxt', '.cache', '.turbo', '.idea',
]);
const ALLOWED_DOT_DIRS = new Set(['.github', '.agents', '.gemini']);
const WORKSPACE_DEPTH = 3;
const WATCH_DIR_DEPTH = 2;
const WORKSPACE_MAX_FILES = 500;
const WORKSPACE_MAX_ROOTS = 8;

const history = join(stateDir, 'mru');
function recent() {
  mkdirSync(history, { recursive: true, mode: 0o700 });
  return readdirSync(history).filter(name => /^[a-f0-9]{64}$/.test(name)).flatMap(name => {
    const file = join(history, name);
    try { return [{ file, at: statSync(file).mtimeMs, value: readFileSync(file, 'utf8') }]; }
    catch { return []; }
  }).sort((a, b) => b.at - a.at);
}

// Context handles can expire or rotate. Keep the classification of their directories
// independently so subsequent workspace scans cannot reclassify them as shared files.
const artifactHistory = join(stateDir, 'artifact-roots');

export function recordArtifactDirectory(dir: string) {
  if (!dir) return;
  mkdirSync(artifactHistory, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(dir).digest('hex');
  const file = join(artifactHistory, key);
  if (existsSync(file)) return;
  const temp = join(artifactHistory, '.' + randomUUID());
  try {
    writeFileSync(temp, dir, { mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
}

function canonicalDirectories(dirs: string[]) {
  const roots = new Set<string>();
  for (const dir of dirs) {
    try { roots.add(absolute(dir)); } catch { /* directory no longer exists */ }
  }
  return [...roots];
}

function artifactVisibility(options: DiscoverOptions) {
  const own = canonicalDirectories(artifactDirectories(options));
  const recorded = existsSync(artifactHistory)
    ? readdirSync(artifactHistory).filter(key => /^[a-f0-9]{64}$/.test(key))
      .map(key => readFileSync(join(artifactHistory, key), 'utf8'))
    : [];
  const known = canonicalDirectories(recorded);
  const [gemini] = canonicalDirectories([join(homedir(), '.gemini')]);
  const contains = (root: string, file: string) => root === file || isWithinRoot(root, file);
  function isArtifact(file: string) {
    return (gemini && isWithinRoot(gemini, file) && toPosix(relative(gemini, file)).split('/')[1] === 'brain')
      || known.some(root => contains(root, file)) || own.some(root => contains(root, file));
  }
  return { isArtifact, visible: (file: string) => own.some(root => contains(root, file)) || !isArtifact(file) };
}

export function isArtifactPath(file: string, context: DiscoverOptions = {}) {
  return Boolean(artifactVisibility(context).isArtifact(file));
}

export function remember(file: string, context: DiscoverOptions = {}) {
  // Conversation artifacts are already listed by their directory. Keep them out of the shared MRU.
  if (isArtifactPath(file, context)) return;
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const temp = join(history, '.' + randomUUID());
  try {
    writeFileSync(temp, file, { mode: 0o600 });
    renameSync(temp, join(history, createHash('sha256').update(file).digest('hex')));
  } finally { rmSync(temp, { force: true }); }
  for (const old of recent().slice(20)) rmSync(old.file, { force: true });
}

export function listWorkspaces(): string[] {
  return readState<string[]>('workspaces', []).filter(dir => {
    try { return statSync(dir).isDirectory(); } catch { return false; }
  });
}

export function rememberWorkspace(dirInput: string): string | null {
  try {
    const dir = absolute(dirInput);
    if (!statSync(dir).isDirectory()) return null;
    const next = [dir, ...listWorkspaces().filter(item => item !== dir)].slice(0, WORKSPACE_MAX_ROOTS);
    writeState('workspaces', next);
    return dir;
  } catch {
    return null;
  }
}

export function rememberWorkspaceForFile(file: string, explicitRoot?: string): string | null {
  if (explicitRoot) return rememberWorkspace(explicitRoot);
  const gitRoot = findGitRoot(dirname(file));
  if (gitRoot) return rememberWorkspace(gitRoot);
  return null;
}

export function removeWorkspace(dirInput: string): string[] {
  let resolved = dirInput;
  try { resolved = absolute(dirInput); } catch { /* keep raw */ }
  const next = listWorkspaces().filter(dir => dir !== dirInput && dir !== resolved);
  writeState('workspaces', next);
  return next;
}

export function boundaryRoots(): string[] {
  const watched = readState<string[]>('watchDirs', []);
  return [...new Set([...listWorkspaces(), ...watched])];
}

type Candidate = { file: string; at: number; root: string };
export type ObserveDirectory = (dir: string, changed: (name: string) => boolean) => void;
interface ScanBudget {
  observe?: ObserveDirectory;
  maxFiles: number;
  filesFound: number;
  ignoreGenerated: boolean;
  visible: (file: string) => boolean;
}

function shouldSkipDir(name: string, ignoreGenerated: boolean) {
  if (name === 'node_modules') return true;
  if (name.startsWith('.') && !ALLOWED_DOT_DIRS.has(name)) return true;
  return ignoreGenerated && IGNORED_DIRS.has(name);
}

async function scan(dir: string, depth: number, root: string, budget: ScanBudget): Promise<Candidate[]> {
  if (budget.filesFound >= budget.maxFiles || !budget.visible(dir)) return [];
  const files: Candidate[] = [];
  try {
    if (!(await lstat(dir)).isDirectory()) return files;
    const known = new Set<string>();
    let listed = false;
    budget.observe?.(dir, name => {
      if (!listed) return true;
      const file = join(dir, name);
      if (known.has(name)) return !existsSync(file);
      if (!name.startsWith('.') && supported(name)) return true;
      if (!depth || shouldSkipDir(name, budget.ignoreGenerated)) return false;
      try { return statSync(file).isDirectory(); } catch { return false; }
    });
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() || (entry.isFile() && supported(entry.name))) known.add(entry.name);
    }
    listed = true;
    for (const entry of entries) {
      if (budget.filesFound >= budget.maxFiles) break;
      const isHidden = entry.name.startsWith('.');
      if (entry.isDirectory()) {
        if (depth > 0 && !shouldSkipDir(entry.name, budget.ignoreGenerated)) {
          files.push(...await scan(join(dir, entry.name), depth - 1, root, budget));
        }
        continue;
      }
      if (isHidden) continue;
      if (entry.isFile() && supported(entry.name)) {
        const file = join(dir, entry.name);
        try {
          files.push({ file: await realpath(file), at: (await stat(file)).mtimeMs, root });
          budget.filesFound++;
        } catch { /* ignore unreadable/transient files */ }
      }
    }
  } catch { /* directory can disappear during listing */ }
  return files;
}

function fallbackArtifactDirs(conversation: string): string[] {
  if (!/^[\da-f-]{8,}$/i.test(conversation)) return [];
  const root = join(homedir(), '.gemini');
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => join(root, d.name, 'brain', conversation));
  } catch {
    return [];
  }
}

function toPosix(value: string) {
  return value.replace(/\\/g, '/');
}

function buildRootLabels(roots: string[]): Map<string, string> {
  const unique = [...new Set(roots)];
  const labels = new Map<string, string>();
  const depths = new Map<string, number>();
  const labelFor = (root: string, depth: number) => {
    const parts = toPosix(root).split('/').filter(Boolean);
    if (!parts.length) return root;
    return parts.slice(-depth).join('/');
  };
  for (const root of unique) {
    depths.set(root, 1);
    labels.set(root, labelFor(root, 1));
  }
  for (let pass = 0; pass < 5; pass++) {
    const counts = new Map<string, string[]>();
    for (const root of unique) {
      const label = labels.get(root)!;
      const bucket = counts.get(label) || [];
      bucket.push(root);
      counts.set(label, bucket);
    }
    let changed = false;
    for (const colliding of counts.values()) {
      if (colliding.length < 2) continue;
      for (const root of colliding) {
        const nextDepth = (depths.get(root) || 1) + 1;
        const nextLabel = labelFor(root, nextDepth);
        if (nextLabel !== labels.get(root)) {
          depths.set(root, nextDepth);
          labels.set(root, nextLabel);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return labels;
}

function relativeDetail(root: string, rootLabel: string, file: string) {
  const relDir = toPosix(dirname(relative(root, file)));
  if (!relDir || relDir === '.') return rootLabel;
  return rootLabel ? `${rootLabel}/${relDir}` : relDir;
}

function standaloneDetail(file: string, includeGrandparent = false) {
  const dir = dirname(file);
  const parent = basename(dir);
  if (!includeGrandparent) return parent;
  const grand = basename(dirname(dir));
  return grand && grand !== parent ? `${grand}/${parent}` : parent;
}

export interface DiscoverOptions {
  conversation?: string;
  artifactDirs?: string[];
  workspaceRoots?: string[];
}

function artifactDirectories(options: DiscoverOptions) {
  return options.artifactDirs?.length ? options.artifactDirs : fallbackArtifactDirs(options.conversation || '');
}

export async function discover(options: DiscoverOptions = {}, observe?: ObserveDirectory) {
  const { visible } = artifactVisibility(options);
  const rawArtifactDirs = artifactDirectories(options);
  const folders = readState<string[]>('watchDirs', []);
  const rawWorkspaces = options.workspaceRoots?.length ? options.workspaceRoots : listWorkspaces();

  const canonicalRoots = async (input: string[]) => {
    const resolved: string[] = [];
    for (const item of input) {
      try {
        const r = await realpath(item);
        if ((await lstat(r)).isDirectory()) resolved.push(r);
      } catch { observe?.(item, () => true); }
    }
    return [...new Set(resolved)];
  };

  observe?.(artifactHistory, name => /^[a-f0-9]{64}$/.test(name));
  const artifactDirs = await canonicalRoots(rawArtifactDirs);
  const workspaces = (await canonicalRoots(rawWorkspaces)).filter(visible);
  const watchedDirs = (await canonicalRoots(folders)).filter(visible);

  async function scanRoots(roots: string[], depth: number, maxFiles: number, ignoreGenerated: boolean) {
    return (await Promise.all(roots.map(async root => {
      const budget: ScanBudget = { maxFiles, filesFound: 0, ignoreGenerated, visible, observe };
      return scan(root, depth, root, budget);
    }))).flat();
  }

  const artifacts = await scanRoots(artifactDirs, 1, 200, false);
  const workspaceFiles = await scanRoots(workspaces, WORKSPACE_DEPTH, WORKSPACE_MAX_FILES, true);
  const watched = await scanRoots(watchedDirs, WATCH_DIR_DEPTH, 300, false);

  mkdirSync(history, { recursive: true, mode: 0o700 });
  const validated = (file: string) => {
    try { return [documentPath(file)]; } catch { return []; }
  };
  const historyEntries = recent();
  const historyKeys = new Set(historyEntries.map(entry => basename(entry.file)));
  observe?.(history, name => /^[a-f0-9]{64}$/.test(name) && (!historyKeys.has(name) || !existsSync(join(history, name))));
  observe?.(stateDir, name => name === 'workspaces.json' || name === 'watchDirs.json');
  const recentFiles = historyEntries.flatMap(x => validated(x.value).filter(visible).map(file => ({ file, at: x.at })));

  const wsLabels = buildRootLabels(workspaces);
  const watchLabels = buildRootLabels(watchedDirs);

  const metaByFile = new Map<string, DiscoveredDocument>();
  const addItem = (file: string, detail: string, group: DocumentGroup) => {
    if (!metaByFile.has(file)) metaByFile.set(file, { file, detail, group });
  };
  for (const item of [...artifacts].sort((a, b) => b.at - a.at)) {
    addItem(item.file, relativeDetail(item.root, '', item.file), 'artifact');
  }
  for (const item of [...workspaceFiles].sort((a, b) => b.at - a.at)) {
    const label = wsLabels.get(item.root) || basename(item.root);
    addItem(item.file, relativeDetail(item.root, label, item.file), 'workspace');
  }
  for (const item of [...watched].sort((a, b) => b.at - a.at)) {
    const label = watchLabels.get(item.root) || basename(item.root);
    addItem(item.file, relativeDetail(item.root, label, item.file), 'watched');
  }
  for (const item of recentFiles) {
    addItem(item.file, standaloneDetail(item.file), 'recent');
  }

  // Disambiguate standalone/recent files that share both basename and immediate parent name.
  const recentKeyCounts = new Map<string, number>();
  for (const doc of metaByFile.values()) {
    if (doc.group !== 'recent') continue;
    const key = `${basename(doc.file)}\0${doc.detail}`;
    recentKeyCounts.set(key, (recentKeyCounts.get(key) || 0) + 1);
  }
  for (const doc of metaByFile.values()) {
    if (doc.group !== 'recent') continue;
    const key = `${basename(doc.file)}\0${doc.detail}`;
    if ((recentKeyCounts.get(key) || 0) > 1) doc.detail = standaloneDetail(doc.file, true);
  }

  const orderedFiles = [...new Set([
    ...[...artifacts].sort((a, b) => b.at - a.at).map(x => x.file),
    ...[...workspaceFiles].sort((a, b) => b.at - a.at).map(x => x.file),
    ...[...watched, ...recentFiles].sort((a, b) => b.at - a.at).map(x => x.file),
  ])];

  const items = orderedFiles.map(file => metaByFile.get(file)!).filter(Boolean);
  return { files: orderedFiles, items, workspaces, watchDirs: watchedDirs };
}
