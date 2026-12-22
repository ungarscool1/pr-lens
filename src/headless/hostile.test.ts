import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileRunner } from '../main/exec/exec';
import type { Exec } from '../main/exec/exec';
import { AppError } from '../shared/errors';
import { Report } from './report';
import { reviewLocal } from './review';

const KEY = `AKIA${'IOSFODNN7EXAMPLE'}`;
const SECRET = `const id = '${KEY}';\n`;

type Files = Record<string, string | Buffer>;
const repos: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(repos.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function git(repo: string, ...args: string[]): string {
  const user = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  return execFileSync('git', [...user, '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
}

async function write(repo: string, files: Files): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), content);
  }
}

function commit(repo: string): string {
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'x');
  return git(repo, 'rev-parse', 'HEAD');
}

async function review(
  before: Files,
  change: Files | ((repo: string) => Promise<void>),
  opts: { config?: Record<string, string>; exec?: Exec } = {},
): Promise<Report> {
  const repo = await mkdtemp(join(tmpdir(), 'pr-lens-hostile-'));
  repos.push(repo);
  git(repo, 'init', '-q');
  await write(repo, { 'readme.txt': 'one\n\nthree\n', ...before });
  const base = commit(repo);
  await (typeof change === 'function' ? change(repo) : write(repo, change));
  const head = commit(repo);
  for (const [key, value] of Object.entries(opts.config ?? {})) git(repo, 'config', key, value);
  const report = Report.parse(
    await reviewLocal(opts.exec ?? execFileRunner, { repo, base, head, maxFindings: 20 }),
  );
  expect(JSON.stringify(report)).not.toContain(KEY);
  return report;
}

const found = (r: Report): string[] => r.findings.map((f) => `${f.rule} ${f.path}`);
const codes = (r: Report): string[] => r.errors.map((e) => e.code);

/** `name` is changed, and called from a file that is not. */
const called = (name: string): { before: Files; after: Files } => ({
  before: {
    'src/a.ts': `export function ${name}() {\n  return 1;\n}\n`,
    'src/b.ts': `import { ${name} } from './a';\nexport function b() {\n  return ${name}();\n}\n`,
  },
  after: { 'src/a.ts': `export function ${name}() {\n  return 2;\n}\n` },
});

describe('files that try not to be read', () => {
  it.each(['* -diff', '* binary', '* diff=custom'])('reads past the attribute %s', async (line) => {
    const report = await review(
      {},
      { '.gitattributes': `${line}\n`, 'k.txt': SECRET },
      { config: { 'diff.custom.binary': 'true' } },
    );
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
    expect(report.status).toBe('complete');
  });

  it('reads a file that holds a NUL byte', async () => {
    const report = await review({}, { 'k.txt': `${SECRET}\0\n` });
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
  });

  it('says so when a changed source file is left out of the impact map', async () => {
    const report = await review({}, { 'k.ts': `${SECRET}// \0\n` });
    expect(found(report)).toEqual(['secret-in-diff k.ts']);
    expect([report.status, codes(report)]).toEqual(['partial', ['FILES_NOT_MAPPED']]);
  });

  it('reads UTF-16', async () => {
    const report = await review({}, { 'k.txt': Buffer.from(SECRET, 'utf16le') });
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
  });

  it('checks generated files and lockfiles', async () => {
    const report = await review({}, { 'api.generated.ts': SECRET, 'yarn.lock': SECRET });
    expect(found(report).sort()).toEqual([
      'secret-in-diff api.generated.ts',
      'secret-in-diff yarn.lock',
    ]);
    expect(report.status).toBe('complete');
  });

  it('is not complete when the diff as text is too large', async () => {
    const exec: Exec = (req) =>
      req.args.includes('--text')
        ? Promise.reject(new AppError('EXEC_FAILED', 'Too much output.'))
        : execFileRunner(req);
    const report = await review({}, { 'blob.bin': 'a\0b', 'k.txt': SECRET }, { exec });
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
    expect([report.status, codes(report)]).toEqual(['partial', ['DIFF_INCOMPLETE']]);
    expect(report.files).toContainEqual({
      path: 'blob.bin',
      risk: 'none',
      reason: 'could not be read',
    });
  });

  it('is not complete when the patch lacks a file git lists', async () => {
    const exec: Exec = async (req) => {
      const result = await execFileRunner(req);
      return req.args.includes('-p') ? { ...result, stdout: '' } : result;
    };
    const report = await review({}, { 'k.txt': SECRET }, { exec });
    expect([report.status, codes(report)]).toEqual(['partial', ['DIFF_INCOMPLETE']]);
  });

  it('stays complete for changes that have no lines to show', async () => {
    const report = await review(
      { 'mode.sh': 'x\n', 'empty-old': '', 'old name.txt': 'a\nb\nc\n', link: 'x\n' },
      async (repo) => {
        await write(repo, { 'empty-new': '', 'icon.png': Buffer.from([0x89, 0x50, 0, 0xff, 10]) });
        await chmod(join(repo, 'mode.sh'), 0o755);
        await rename(join(repo, 'old name.txt'), join(repo, 'new name.txt'));
        await rm(join(repo, 'empty-old'));
        await rm(join(repo, 'link'));
        await symlink('mode.sh', join(repo, 'link'));
      },
    );
    expect([report.status, report.errors]).toEqual(['complete', []]);
  });
});

describe("the repository's own git settings", () => {
  it.each([
    ['diff.noprefix', 'true'],
    ['diff.mnemonicPrefix', 'true'],
    ['diff.srcPrefix', 'x/'],
    ['diff.dstPrefix', 'x/'],
    ['diff.relative', 'true'],
    ['diff.context', '0'],
    ['diff.suppressBlankEmpty', 'true'],
    ['diff.external', '/bin/false'],
    ['diff.orderFile', '/nonexistent'],
    ['color.ui', 'always'],
    ['core.quotePath', 'false'],
    ['core.bigFileThreshold', '1'],
  ])('%s=%s changes nothing', async (key, value) => {
    const change = { 'readme.txt': `one\n\nthree\n${SECRET}`, 'é.txt': 'x\n' };
    const report = await review({}, change, { config: { [key]: value } });
    expect([report.status, found(report)]).toEqual(['complete', ['secret-in-diff readme.txt']]);
    expect(report.findings[0]?.anchor.start_line).toBe(4);
    expect(report.files.map((f) => f.path)).toEqual(['readme.txt', 'é.txt']);
  });

  it('reads the commit, not a replacement for its content', async () => {
    const report = await review({}, async (repo) => {
      await write(repo, { 'k.txt': SECRET, 'clean.txt': 'clean\n' });
      git(repo, 'add', '-A');
      git(repo, 'replace', git(repo, 'rev-parse', ':k.txt'), git(repo, 'rev-parse', ':clean.txt'));
    });
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
  });
});

describe('one odd input does not cost the other findings', () => {
  it('shortens a very long name', async () => {
    const { before, after } = called('n'.repeat(5000));
    const report = await review(before, { ...after, 'k.txt': SECRET });
    expect(found(report)).toEqual(['secret-in-diff k.txt', 'untested-impact src/a.ts']);
    expect(report.findings[1]?.title).toMatch(/^n+… changed, has callers outside this change/);
  });

  it('masks a name that is itself a secret', async () => {
    const { before, after } = called(KEY);
    expect(found(await review(before, after))).toEqual(['untested-impact src/a.ts']);
  });

  it('keeps the secrets when the impact map cannot be built', async () => {
    const depth = 60_000;
    const deep = `export const x = ${'['.repeat(depth)}${']'.repeat(depth)};\n`;
    const report = await review({}, { 'deep.ts': deep, 'k.txt': SECRET });
    expect(found(report)).toEqual(['secret-in-diff k.txt']);
    expect([report.status, codes(report)]).toEqual(['partial', ['IMPACT_FAILED']]);
  });
});
