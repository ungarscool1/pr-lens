import { MAX_SOURCE_BYTES, MAX_SOURCE_FILE_BYTES, parseTree } from '../main/git/git';
import type { TreeEntry } from '../main/git/git';
import { AppError } from '../shared/errors';
import type { Exec } from '../main/exec/exec';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface LocalGit {
  /** The full SHA of a commit that is present in the repository. */
  commit(sha: string): Promise<string>;
  /** What `head` changed since it left `base`. */
  diff(base: string, head: string): Promise<string>;
  tree(sha: string): Promise<TreeEntry[]>;
  read(entries: readonly TreeEntry[]): Promise<{ path: string; text: string }[]>;
}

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
        GIT_TERMINAL_PROMPT: '0',
      },
      timeoutMs: 120_000,
      maxBufferBytes: 256 * 1024 * 1024,
      ...opts,
    });
    if (r.code !== 0) throw new AppError('EXEC_FAILED', `git ${args[0] ?? ''} failed.`);
    return r.stdout;
  };
  return {
    async commit(sha) {
      if (!SHA.test(sha)) throw new AppError('BAD_INPUT', 'Expected full commit SHAs.');
      return (await run(['rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`])).trim();
    },
    diff: (base, head) =>
      run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-M', `${base}...${head}`]),
    tree: async (sha) => parseTree(await run(['ls-tree', '-r', '-z', sha])),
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
