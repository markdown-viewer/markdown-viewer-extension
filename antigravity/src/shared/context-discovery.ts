import { execFile } from 'node:child_process';
import { basename, dirname, join, relative } from 'node:path';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { isWithinRoot } from '../../../src/utils/local-asset-path';
import { createHash, randomUUID } from 'node:crypto';
import { absolute, documentPath, findGitRoot, InputError, isOpenApiDocument, isOpenApiTreeCandidate, supported } from './path-guard';
import { stateDir, readState, writeState } from './state-store';

const execFileAsync = promisify(execFile);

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
const TREE_SCAN_DEPTH = 6;
export const VIRTUAL_ARTIFACTS_ROOT = 'virtual:artifacts';
export const VIRTUAL_RECENT_ROOT = 'virtual:recent';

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

export function isVisibleDocument(file: string, context: DiscoverOptions) {
  return artifactVisibility(context).visible(file);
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
export type ObserveDirectory = (
  dir: string,
  changed: (name: string, event: string) => boolean,
  rootId?: string,
  recursive?: boolean,
  onModified?: (relName: string) => string | null,
) => void;
interface ScanBudget {
  observe?: ObserveDirectory;
  maxFiles: number;
  filesFound: number;
  incomplete?: boolean;
  ignoreGenerated: boolean;
  visible: (file: string) => boolean;
}

function shouldSkipDir(name: string, ignoreGenerated: boolean) {
  if (name === 'node_modules') return true;
  if (name.startsWith('.') && !ALLOWED_DOT_DIRS.has(name)) return true;
  return ignoreGenerated && IGNORED_DIRS.has(name);
}

function isSupportedTreeFile(filePath: string, name: string): boolean {
  if (supported(name)) return true;
  return isOpenApiTreeCandidate(name) && isOpenApiDocument(filePath, 1024);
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
      if (!name.startsWith('.') && isSupportedTreeFile(file, name)) return true;
      if (!depth || shouldSkipDir(name, budget.ignoreGenerated)) return false;
      try { return statSync(file).isDirectory(); } catch { return false; }
    });
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() || (entry.isFile() && isSupportedTreeFile(join(dir, entry.name), entry.name))) {
        known.add(entry.name);
      }
    }
    listed = true;
    for (const entry of entries) {
      if (budget.filesFound >= budget.maxFiles) break;
      const isHidden = entry.name.startsWith('.');
      if (entry.isDirectory()) {
        if (depth > 0 && !shouldSkipDir(entry.name, budget.ignoreGenerated)) {
          for (const child of await scan(join(dir, entry.name), depth - 1, root, budget)) files.push(child);
        }
        continue;
      }
      if (isHidden) continue;
      if (entry.isFile()) {
        const file = join(dir, entry.name);
        if (!isSupportedTreeFile(file, entry.name)) continue;
        try {
          files.push({ file: await realpath(file), at: (await stat(file)).mtimeMs, root });
          budget.filesFound++;
        } catch { budget.incomplete = true; }
      }
    }
  } catch { budget.incomplete = true; }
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

export function documentDetail(file: string, options: DiscoverOptions = {}): string {
  const ownArtifacts = canonicalDirectories(artifactDirectories(options));
  for (const root of ownArtifacts) {
    if (isWithinRoot(root, file)) return relativeDetail(root, '', file) || 'Artifacts';
  }
  const workspaces = canonicalDirectories(options.workspaceRoots?.length ? options.workspaceRoots : listWorkspaces());
  const wsLabels = buildRootLabels(workspaces);
  for (const root of workspaces) {
    if (isWithinRoot(root, file)) return relativeDetail(root, wsLabels.get(root) || basename(root), file);
  }
  const watchedDirs = canonicalDirectories(readState<string[]>('watchDirs', []));
  const watchLabels = buildRootLabels(watchedDirs);
  for (const root of watchedDirs) {
    if (isWithinRoot(root, file)) return relativeDetail(root, watchLabels.get(root) || basename(root), file);
  }
  return standaloneDetail(file);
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

export interface TreeRootDescriptor {
  id: string;
  kind: DocumentGroup;
  label: string;
  path?: string;
}

export interface TreeFileEntry {
  file: string;
  rel: string;
  mtime: number;
  detail?: string;
}

export interface RootTreeIndex {
  root: string;
  kind: DocumentGroup;
  label: string;
  files: TreeFileEntry[];
  incomplete: boolean;
}

async function canonicalExistingDirs(input: string[]): Promise<string[]> {
  const resolved: string[] = [];
  for (const item of input) {
    try {
      const r = await realpath(item);
      if ((await lstat(r)).isDirectory()) resolved.push(r);
    } catch { /* missing */ }
  }
  return [...new Set(resolved)];
}

export async function listTreeRoots(options: DiscoverOptions = {}, observe?: ObserveDirectory): Promise<{
  roots: TreeRootDescriptor[];
  workspaces: string[];
  watchDirs: string[];
  artifactDirs: string[];
}> {
  const { visible } = artifactVisibility(options);
  const rawArtifactDirs = artifactDirectories(options);
  const folders = readState<string[]>('watchDirs', []);
  const rawWorkspaces = options.workspaceRoots?.length ? options.workspaceRoots : listWorkspaces();

  observe?.(artifactHistory, name => /^[a-f0-9]{64}$/.test(name), VIRTUAL_ARTIFACTS_ROOT);
  observe?.(stateDir, name => name === 'workspaces.json' || name === 'watchDirs.json', '__roots__');

  const artifactDirs = await canonicalExistingDirs(rawArtifactDirs);
  const workspaces = (await canonicalExistingDirs(rawWorkspaces)).filter(visible);
  const workspaceSet = new Set(workspaces);
  const watchedDirs = (await canonicalExistingDirs(folders)).filter(dir => visible(dir) && !workspaceSet.has(dir));

  const wsLabels = buildRootLabels(workspaces);
  const watchLabels = buildRootLabels(watchedDirs);

  const roots: TreeRootDescriptor[] = [];
  if (artifactDirs.length > 0) {
    roots.push({ id: VIRTUAL_ARTIFACTS_ROOT, kind: 'artifact', label: 'Artifacts' });
  }
  for (const dir of workspaces) {
    roots.push({ id: dir, kind: 'workspace', label: wsLabels.get(dir) || basename(dir), path: dir });
  }
  for (const dir of watchedDirs) {
    roots.push({ id: dir, kind: 'watched', label: watchLabels.get(dir) || basename(dir), path: dir });
  }
  roots.push({ id: VIRTUAL_RECENT_ROOT, kind: 'recent', label: 'Recent' });

  return { roots, workspaces, watchDirs: watchedDirs, artifactDirs };
}

async function listGitFiles(rootDir: string, visible: (file: string) => boolean): Promise<Pick<RootTreeIndex, 'files' | 'incomplete'> | null> {
  if (!existsSync(join(rootDir, '.git'))) return null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', rootDir, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
    );
    const rawEntries = stdout.split('\0').filter(Boolean);
    const results: TreeFileEntry[] = [];
    let incomplete = false;
    for (const rawRel of rawEntries) {
      const isDirect = supported(rawRel);
      if (!isDirect && !isOpenApiTreeCandidate(rawRel)) continue;
      const abs = join(rootDir, rawRel);
      try {
        const s = await stat(abs);
        if (!s.isFile()) continue;
        const real = await realpath(abs);
        if (!isWithinRoot(rootDir, real)) continue;
        if (!visible(real)) continue;
        if (!isDirect && !isOpenApiDocument(real, 1024)) continue;
        results.push({ file: real, rel: toPosix(rawRel), mtime: s.mtimeMs });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true;
      }
    }
    return { files: results, incomplete };
  } catch {
    return null;
  }
}

const MAX_NON_RECURSIVE_DIR_WATCHES = 64;

function attachRootRecursiveWatch(
  rootDir: string,
  rootId: string,
  entries: TreeFileEntry[],
  observe?: ObserveDirectory,
) {
  if (!observe) return;
  const known = new Set(entries.map(e => e.rel));
  const checkChanged = (rawName: string, event: string) => {
    const rel = toPosix(rawName).replace(/^\/+/, '');
    if (!rel) return event === 'rename';
    const parts = rel.split('/');
    if (parts.some(seg => seg === '.git' || seg === 'node_modules')) return false;
    const full = join(rootDir, rel);
    if (known.has(rel)) {
      // Membership changed only if the known file disappeared; in-place saves do not rebuild the tree.
      return !existsSync(full);
    }
    if (!supported(rel)) {
      if (isOpenApiTreeCandidate(rel) && existsSync(full) && isOpenApiDocument(full, 1024)) {
        return true;
      }
      // A newly created directory might contain supported files.
      if (event === 'rename') {
        try { return statSync(full).isDirectory(); } catch { return false; }
      }
      return false;
    }
    return existsSync(full);
  };
  const checkModified = (rawName: string): string | null => {
    const rel = toPosix(rawName).replace(/^\/+/, '');
    if (!rel || !known.has(rel)) return null;
    const full = join(rootDir, rel);
    try {
      return statSync(full).isFile() ? full : null;
    } catch {
      return null;
    }
  };
  if (process.platform === 'darwin' || process.platform === 'win32') {
    observe(rootDir, checkChanged, rootId, true, checkModified);
    return;
  }
  // On Linux, fs.watch({ recursive: true }) allocates one inotify watch per subdirectory
  // including node_modules/.git and can exhaust user watches (ENOSPC). Watch only the
  // root and discovered document parent directories non-recursively, bounded to a safe cap.
  const dirPrefixes = new Set<string>(['']);
  for (const entry of entries) {
    const parts = entry.rel.split('/');
    parts.pop();
    let acc = '';
    for (const seg of parts) {
      if (IGNORED_DIRS.has(seg)) break;
      acc = acc ? `${acc}/${seg}` : seg;
      dirPrefixes.add(acc);
    }
  }
  const ordered = [...dirPrefixes]
    .sort((a, b) => (a ? a.split('/').length : 0) - (b ? b.split('/').length : 0) || a.localeCompare(b))
    .slice(0, MAX_NON_RECURSIVE_DIR_WATCHES);
  for (const prefix of ordered) {
    const targetDir = prefix ? join(rootDir, prefix) : rootDir;
    const withPrefix = (name: string) => {
      const cleaned = toPosix(name).replace(/^\/+/, '');
      if (!cleaned) return '';
      return prefix ? `${prefix}/${cleaned}` : cleaned;
    };
    observe(
      targetDir,
      (name, event) => checkChanged(withPrefix(name), event),
      rootId,
      false,
      name => checkModified(withPrefix(name)),
    );
  }
}

export async function indexRootTree(
  rootId: string,
  options: DiscoverOptions,
  observe?: ObserveDirectory,
): Promise<RootTreeIndex> {
  const { visible } = artifactVisibility(options);
  if (rootId === VIRTUAL_ARTIFACTS_ROOT) {
    const dirs = await canonicalExistingDirs(artifactDirectories(options));
    const files: TreeFileEntry[] = [];
    let incomplete = false;
    for (const dir of dirs) {
      const budget: ScanBudget = { maxFiles: Infinity, filesFound: 0, ignoreGenerated: false, visible };
      const scanned = await scan(dir, 2, dir, budget);
      const entries = scanned.map(item => ({
        file: item.file, rel: toPosix(relative(dir, item.file)), mtime: item.at,
      }));
      attachRootRecursiveWatch(dir, rootId, entries, observe);
      for (const entry of entries) files.push(entry);
      if (budget.incomplete) incomplete = true;
    }
    files.sort((a, b) => b.mtime - a.mtime);
    return { root: rootId, kind: 'artifact', label: 'Artifacts', files, incomplete };
  }

  if (rootId === VIRTUAL_RECENT_ROOT) {
    const historyEntries = recent();
    const historyKeys = new Set(historyEntries.map(entry => basename(entry.file)));
    observe?.(history, name => /^[a-f0-9]{64}$/.test(name)
      && (!historyKeys.has(name) || !existsSync(join(history, name))), rootId);
    const files = historyEntries.flatMap(entry => {
      try {
        const file = documentPath(entry.value);
        if (!visible(file)) return [];
        return [{ file, rel: basename(file), detail: standaloneDetail(file), mtime: entry.at }];
      } catch { return []; }
    });
    return { root: rootId, kind: 'recent', label: 'Recent', files, incomplete: false };
  }

  const rootDir = absolute(rootId);
  const { roots } = await listTreeRoots(options);
  const matchedRoot = roots.find(r => r.id === rootDir);
  if (!matchedRoot) {
    throw new InputError('Root directory is not registered', 403);
  }
  const kind = matchedRoot.kind;
  const label = matchedRoot.label;
  let index = await listGitFiles(rootDir, visible);
  if (!index) {
    const budget: ScanBudget = { maxFiles: Infinity, filesFound: 0, ignoreGenerated: kind === 'workspace', visible };
    const scanned = await scan(rootDir, TREE_SCAN_DEPTH, rootDir, budget);
    index = {
      files: scanned.map(item => ({ file: item.file, rel: toPosix(relative(rootDir, item.file)), mtime: item.at })),
      incomplete: Boolean(budget.incomplete || existsSync(join(rootDir, '.git'))),
    };
  }
  index.files.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { sensitivity: 'base' }) || a.rel.localeCompare(b.rel));
  attachRootRecursiveWatch(rootDir, rootDir, index.files, observe);
  return { root: rootDir, kind, label, ...index };
}

export async function matchOpaqueFileInRoots(name: string, content: string, options: DiscoverOptions) {
  const matches: Array<{ file: string; root: string; detail: string }> = [];
  const target = basename(name.trim()).toLowerCase();
  let complete = true;
  if (!target) return { matches, complete };
  const { roots } = await listTreeRoots(options);
  const seen = new Set<string>();
  for (const root of roots) {
    try {
      const index = await indexRootTree(root.id, options);
      if (index.incomplete) complete = false;
      for (const entry of index.files) {
        if (basename(entry.file).toLowerCase() !== target || seen.has(entry.file)) continue;
        seen.add(entry.file);
        try {
          if (await readFile(entry.file, 'utf8') === content) {
            matches.push({ file: entry.file, root: root.label, detail: entry.detail || entry.rel });
            if (matches.length >= 30) return { matches, complete: false };
          }
        } catch { complete = false; }
      }
    } catch { complete = false; }
  }
  return { matches, complete };
}
