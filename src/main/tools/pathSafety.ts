/**
 * Resolves model-supplied paths against the project root and guarantees that
 * the result stays inside it - lexically AND after following symlinks/junctions.
 */
import { promises as fs, realpath as realpathCb } from 'node:fs';
import { promisify } from 'node:util';
import path from 'node:path';

const isWindows = process.platform === 'win32';
const realpathNative = promisify(realpathCb.native);

export class PathSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathSafetyError';
  }
}

export interface ResolvedPath {
  /** Absolute path (lexical, not symlink-resolved) to use for I/O. */
  abs: string;
  /** Path relative to the project root with forward slashes ('.' for the root itself). */
  rel: string;
}

function norm(p: string): string {
  const n = path.resolve(p);
  return isWindows ? n.toLowerCase() : n;
}

/** true when `child` equals `parent` or lies below it (case-insensitive on Windows). */
export function isInside(parent: string, child: string): boolean {
  const p = norm(parent);
  const c = norm(child);
  if (c === p) return true;
  const withSep = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(withSep);
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await realpathNative(p);
  } catch {
    try {
      return await fs.realpath(p);
    } catch {
      return null;
    }
  }
}

/** realpath of the nearest existing ancestor, with the missing tail re-appended. */
async function realpathOfNearestExisting(abs: string): Promise<string> {
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    const real = await realpathOrNull(current);
    if (real !== null) return tail.length ? path.join(real, ...tail.reverse()) : real;
    const parent = path.dirname(current);
    if (parent === current) return abs;
    tail.push(path.basename(current));
    current = parent;
  }
}

const realRootCache = new Map<string, string>();

async function realRoot(root: string): Promise<string> {
  const cached = realRootCache.get(root);
  if (cached) return cached;
  const real = (await realpathOrNull(root)) ?? path.resolve(root);
  realRootCache.set(root, real);
  return real;
}

function outsideError(input: string, root: string): PathSafetyError {
  return new PathSafetyError(
    `Access denied: "${input}" is outside the project folder (${root}). ` +
      'Only files inside the project can be accessed. Use paths relative to the project root.',
  );
}

/** Turns the raw model input into something path.resolve understands, relative to root. */
function preprocess(input: string, root: string): string {
  let p = input.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1).trim();
  }
  if (p === '' || p === '.' || p === './' || p === '.\\') return root;
  if (p.startsWith('file:///')) p = decodeURIComponent(p.slice(isWindows ? 8 : 7));
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    throw new PathSafetyError(`Home-directory paths ("${input}") are not allowed. Use paths relative to the project root.`);
  }
  if (isWindows) {
    // Git-Bash style drive paths: /c/Users/... -> C:/Users/...
    const msys = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (msys) {
      const candidate = `${msys[1]!.toUpperCase()}:${msys[2] ?? '/'}`;
      if (isInside(root, candidate)) return candidate;
    }
    // A leading single slash without a drive ("/src/app.ts") means "from the project root".
    if (/^[\\/](?![\\/])/.test(p)) {
      const asRooted = path.resolve(root, p.replace(/^[\\/]+/, ''));
      return asRooted;
    }
    // Reject alternate data streams and device paths ("file.txt:stream", "CON").
    const withoutDrive = p.replace(/^[a-zA-Z]:/, '');
    if (withoutDrive.includes(':')) {
      throw new PathSafetyError(`Invalid path "${input}": ':' is only allowed after a drive letter.`);
    }
  } else if (p.startsWith('/') && !isInside(root, p)) {
    // Same convenience on POSIX: "/src/x" -> project-relative when it is not an absolute path inside the root.
    return path.resolve(root, p.replace(/^\/+/, ''));
  }
  return path.resolve(root, p);
}

/**
 * Resolves `input` against `workspaceRoot` and verifies containment.
 * Throws PathSafetyError when the path (or what it points to) is outside the project.
 */
export async function resolveWorkspacePath(workspaceRoot: string, input: string | undefined | null): Promise<ResolvedPath> {
  const root = path.resolve(workspaceRoot);
  const raw = input ?? '';
  if (raw.includes('\0')) throw new PathSafetyError('Invalid path: contains a NUL character.');
  const abs = path.resolve(preprocess(raw, root));

  if (!isInside(root, abs)) throw outsideError(raw, root);

  const rootReal = await realRoot(root);
  const real = await realpathOfNearestExisting(abs);
  if (!isInside(rootReal, real) && !isInside(root, real)) throw outsideError(raw, root);

  return { abs, rel: toRel(root, abs) };
}

/** Relative path with forward slashes ('.' for the root). */
export function toRel(root: string, abs: string): string {
  const rel = path.relative(root, abs);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}
