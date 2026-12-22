import { MAX_SOURCE_BYTES, MAX_SOURCE_FILE_BYTES, parseTree } from '../main/git/git';
import type { TreeEntry } from '../main/git/git';
import { AppError } from '../shared/errors';
import type { Exec } from '../main/exec/exec';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/** One changed path as git records it, whatever the attributes and settings say about showing it. */
export interface RawChange {
  path: string;
  /** False for a new mode, and for an added or deleted file that is empty: no lines to expect. */
  hasLines: boolean;
}

export interface LocalDiff {
  patch: string;
  changes: RawChange[];
}

export interface LocalGit {
  /** The full SHA of a commit that is present in the repository. */
  commit(sha: string): Promise<string>;
  /** What `head` changed since it left `base`. */
  diff(base: string, head: string): Promise<LocalDiff>;
  tree(sha: string): Promise<TreeEntry[]>;
  read(entries: readonly TreeEntry[]): Promise<{ path: string; text: string }[]>;
}

const EMPTY_BLOBS = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
]);

/** `diff-tree --raw -z` without renames: `:<mode> <mode> <oid> <oid> <status>`, then the path. */
function parseRaw(output: string): RawChange[] {
  const parts = output.split('\0');
  const changes: RawChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [, , before = '', after = '', status] = (parts[i] ?? '').split(' ');
    const only = status === 'A' ? after : status === 'D' ? before : null;
    changes.push({
      path: parts[i + 1] ?? '',
      hasLines: only === null ? before !== after : !EMPTY_BLOBS.has(only),
    });
  }
  return changes;
}

/**
 * `diff-tree` ignores the settings that shape what `git diff` shows people. The ones it still
 * reads are fixed here, so that the repository cannot change what the parser sees.
 */
const PATCH = [
  '-c',
  'diff.suppressBlankEmpty=false',
  'diff-tree',
  '-r',
  '-p',
  '-M',
  '-l1000',
  '-U3',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--submodule=short',
  '--ignore-submodules=none',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/**
 * Reads objects of a repository that is already on disk: no fetch, no checkout, no index. Only
 * plumbing that runs neither hooks, filters, diff drivers nor a file system monitor is used.
 */
export function createLocalGit(exec: Exec, dir: string): LocalGit {
  const run = async (
    args: string[],
    opts: { input?: string; encoding?: 'utf8' | 'latin1' } = {},
  ): Promise<string> => {
    const r = await exec({
      file: 'git',
      args: [
        '-c',
        'safe.directory=*',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-C',
        dir,
        ...args,
      ],
      env: {
        PATH: process.env.PATH,
        HOME: '/nonexistent',
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_NO_LAZY_FETCH: '1',
        // Either would show other content than the commits hold.
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_GRAFT_FILE: '/dev/null',
        // With an index, git may read a checked-out file in place of the committed one.
        GIT_INDEX_FILE: '/nonexistent/index',
        GIT_TERMINAL_PROMPT: '0',
      },
      timeoutMs: 120_000,
      maxBufferBytes: 256 * 1024 * 1024,
      ...opts,
    });
    if (r.code !== 0) throw new AppError('EXEC_FAILED', 'git could not read the repository.');
    return r.stdout;
  };
  return {
    async commit(sha) {
      if (!SHA.test(sha)) throw new AppError('BAD_INPUT', 'Expected full commit SHAs.');
      return (await run(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])).trim();
    },
    async diff(base, head) {
      const from = (await run(['merge-base', base, head])).trim();
      const changes = parseRaw(
        await run([
          'diff-tree',
          '-r',
          '-z',
          '--raw',
          '--no-abbrev',
          '--no-renames',
          '--no-relative',
          '--ignore-submodules=none',
          from,
          head,
        ]),
      );
      // As text, or an attribute or one NUL byte turns a whole file into "Binary files differ".
      const patch = await run([...PATCH, '--text', from, head]).catch((err: unknown) => {
        // Large binaries can be more than one string holds. The other files are still worth it.
        if (err instanceof AppError && err.code === 'EXEC_FAILED')
          return run([...PATCH, from, head]);
        throw err;
      });
      return { patch, changes };
    },
    tree: async (sha) => parseTree(await run(['ls-tree', '-r', '-z', '--full-tree', sha])),
    async read(entries) {
      if (!entries.length) return [];
      const oids = [...new Set(entries.map((e) => e.oid))];
      const sizes = await run(['cat-file', '--batch-check'], { input: `${oids.join('\n')}\n` });
      const chosen: string[] = [];
      let used = 0;
      for (const line of sizes.split('\n')) {
        const [oid, type, size] = line.split(' ');
        if (!oid || type !== 'blob' || Number(size) > MAX_SOURCE_FILE_BYTES) continue;
        if (used + Number(size) > MAX_SOURCE_BYTES) break;
        used += Number(size);
        chosen.push(oid);
      }
      if (!chosen.length) return [];
      const out = await run(['cat-file', '--batch'], {
        input: `${chosen.join('\n')}\n`,
        encoding: 'latin1',
      });
      const texts = new Map<string, string>();
      for (let pos = 0; pos < out.length;) {
        const end = out.indexOf('\n', pos);
        if (end < 0) break;
        const [oid, , size] = out.slice(pos, end).split(' ');
        const raw = out.slice(end + 1, end + 1 + Number(size));
        pos = end + 2 + Number(size);
        if (oid && !raw.includes('\0')) texts.set(oid, Buffer.from(raw, 'latin1').toString('utf8'));
      }
      return entries.flatMap(({ path, oid }) => {
        const text = texts.get(oid);
        return text === undefined ? [] : [{ path, text }];
      });
    },
  };
}
