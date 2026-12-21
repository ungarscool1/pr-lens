import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { execFileRunner } from '../main/exec/exec';
import { Report } from './report';
import { reviewLocal } from './review';

const KEY = `AKIA${'IOSFODNN7EXAMPLE'}`;

async function sample(): Promise<{ repo: string; base: string; head: string }> {
  const repo = await mkdtemp(join(tmpdir(), 'pr-lens-headless-'));
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
  const commit = (): string => {
    git('add', '-A');
    git('commit', '-qm', 'x');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n');
  await writeFile(
    join(repo, 'src/b.ts'),
    "import { a } from './a';\nexport function b() {\n  return a();\n}\n",
  );
  const base = commit();
  await writeFile(join(repo, 'src/a.ts'), 'export function a() {\n  return 2;\n}\n');
  await writeFile(join(repo, 'src/key.ts'), `export const id = '${KEY}';\n`);
  await writeFile(join(repo, 'main.go'), 'package main\n');
  return { repo, base, head: commit() };
}

describe('reviewLocal', () => {
  it('ranks findings of a local range without a model', async () => {
    const { repo, base, head } = await sample();
    const report = Report.parse(
      await reviewLocal(execFileRunner, { repo, base, head, maxFindings: 20 }),
    );
    expect(report).toMatchObject({ mode: 'deterministic', head_sha: head, base_sha: base });
    expect(report.findings.map((f) => [f.rank, f.rule, f.path])).toEqual([
      [1, 'secret-in-diff', 'src/key.ts'],
      [2, 'untested-impact', 'src/a.ts'],
    ]);
    expect(report.findings[1]?.anchor).toMatchObject({ side: 'RIGHT', start_line: 2 });
    expect(JSON.stringify(report)).not.toContain(KEY);
    // Go needs a language server, which nobody configured here: said, not hidden.
    expect(report.status).toBe('partial');
    expect(report.errors[0]?.code).toBe('LANGUAGE_NOT_MAPPED');
  });

  it('counts what the cap leaves out', async () => {
    const { repo, base, head } = await sample();
    const report = await reviewLocal(execFileRunner, { repo, base, head, maxFindings: 1 });
    expect([report.findings.length, report.omitted_findings]).toEqual([1, 1]);
  });

  it('reports a commit that is not there', async () => {
    const { repo, base } = await sample();
    const report = await reviewLocal(execFileRunner, {
      repo,
      base,
      head: 'f'.repeat(40),
      maxFindings: 5,
    });
    expect(report).toMatchObject({ status: 'failed', findings: [] });
  });
});
