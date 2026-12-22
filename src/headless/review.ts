import type { Exec } from '../main/exec/exec';
import { analyzeImpact } from '../main/impact/analysis';
import { changedLines, isGitHubActionsPath, isImpactSource } from '../main/impact/changes';
import { createImpactService, mergeMaps } from '../main/impact/service';
import { isTerraformSource } from '../main/impact/terraform';
import { buildDiffModel } from '../main/diff/parse';
import type { DiffModel } from '../shared/diff';
import { AppError } from '../shared/errors';
import type { ImpactMap } from '../shared/impact';
import type { Risk } from '../shared/review';
import type { Target } from '../shared/subject';
import { version } from '../../package.json';
import { deriveFindings } from './findings';
import { createLocalGit } from './local-git';
import type { LocalGit, RawChange } from './local-git';
import { REPORT_SCHEMA, RULESET } from './report';
import type { Report, ReportFinding } from './report';

export interface ReviewInput {
  repo: string;
  base: string;
  head: string;
  maxFindings: number;
}

const ORDER: readonly Risk[] = ['none', 'low', 'medium', 'high'];

/** The deterministic analysis of one commit range in a local repository. */
export async function reviewLocal(exec: Exec, input: ReviewInput): Promise<Report> {
  const report: Report = {
    schema: REPORT_SCHEMA,
    tool: { name: 'pr-lens', version, ruleset: RULESET },
    mode: 'deterministic',
    base_sha: null,
    head_sha: null,
    status: 'complete',
    summary: '',
    files: [],
    findings: [],
    omitted_findings: 0,
    errors: [],
  };
  try {
    const git = createLocalGit(exec, input.repo);
    const [base, head] = await Promise.all([git.commit(input.base), git.commit(input.head)]);
    report.base_sha = base;
    report.head_sha = head;
    const { patch, changes } = await git.diff(base, head);
    // No noise globs: a secret in a generated file or a lockfile is as public as any other.
    const diff = buildDiffModel(patch, []);
    const unread = unreadPaths(diff, changes);
    if (unread.size)
      leaveOut(report, 'DIFF_INCOMPLETE', `${unread.size} changed files could not be read.`);
    // Findings that do not need the map must survive source the compiler cannot handle.
    const impact = await impactOf(git, base, head, diff, report).catch((err: unknown) => {
      const { message } = AppError.from(err);
      leaveOut(report, 'IMPACT_FAILED', `The impact map could not be built. ${message}`);
      return null;
    });
    const { findings, omitted, invalid } = deriveFindings(
      diff,
      impact ?? mergeMaps([], []),
      input.maxFindings,
    );
    if (invalid)
      leaveOut(report, 'FINDING_INVALID', `${invalid} findings did not fit the report format.`);
    report.findings = findings;
    report.omitted_findings = omitted;
    report.files = fileRisks(diff, findings, unread);
    report.summary = summarize(diff, impact);
  } catch (err) {
    report.status = 'failed';
    report.errors.push(AppError.from(err).toJSON());
  }
  return report;
}

/** The report stays usable, but may no longer be called complete. */
function leaveOut(report: Report, code: string, message: string): void {
  report.status = 'partial';
  report.errors.push({ code, message });
}

/** What git says changed and the parsed diff does not show, whichever way it got lost. */
function unreadPaths(diff: DiffModel, changes: readonly RawChange[]): Set<string> {
  const read = new Set(
    diff.files
      .filter((f) => !f.binary && (f.hunks.length > 0 || f.status === 'renamed'))
      .flatMap((f) => [f.path, f.oldPath ?? f.path]),
  );
  return new Set(changes.filter((c) => c.hasLines && !read.has(c.path)).map((c) => c.path));
}

const isBuiltIn = (path: string): boolean =>
  isImpactSource(path) || isGitHubActionsPath(path) || isTerraformSource(path);

async function impactOf(
  git: LocalGit,
  baseSha: string,
  headSha: string,
  diff: DiffModel,
  report: Report,
): Promise<ImpactMap> {
  const target: Target = {
    key: headSha,
    headSha,
    subject: {
      kind: 'compare',
      owner: 'local',
      repo: 'local',
      baseSha,
      headSha,
      mode: 'three-dot',
    },
  };
  // Too large, or holding a NUL byte: the service reads such files as if they were not there.
  const unmapped = new Set(changedLines(diff, isBuiltIn).keys());
  let failed = 0;
  const service = createImpactService({
    git: {
      treeEntries: (_repo, sha) => git.tree(sha),
      sourceFiles: async (_repo, _sha, entries) => {
        const files = await git.read(entries);
        for (const f of files) unmapped.delete(f.path);
        return files;
      },
      worktree: () => Promise.reject(new AppError('INTERNAL')),
    },
    review: { loaded: () => ({ target, diff }) },
    // The caller keys results by commit; a run is cheap and holds nothing between two of them.
    cache: { getImpact: async () => null, putImpact: async () => undefined },
    analyze: async (i) => analyzeImpact(i, () => failed++),
    servers: { paths: () => ({}), run: () => Promise.reject(new AppError('INTERNAL')) },
  });
  const impact = await service.get(target.key);
  for (const l of impact.languages) {
    if (l.status === 'mapped') continue;
    leaveOut(report, 'LANGUAGE_NOT_MAPPED', `Changes in ${l.label} are not in the impact map.`);
  }
  if (unmapped.size)
    leaveOut(
      report,
      'FILES_NOT_MAPPED',
      `${unmapped.size} changed files are not in the impact map.`,
    );
  const missing = failed + impact.omittedChanged;
  if (missing)
    leaveOut(
      report,
      'DECLARATIONS_NOT_MAPPED',
      `${missing} changed declarations are not in the impact map.`,
    );
  return impact;
}

function fileRisks(
  diff: DiffModel,
  findings: ReportFinding[],
  unread: ReadonlySet<string>,
): Report['files'] {
  return diff.files
    .map((f) => {
      const own = findings.filter((x) => x.path === f.path);
      const risk = own.reduce<Risk>(
        (max, x) => (ORDER.indexOf(x.severity) > ORDER.indexOf(max) ? x.severity : max),
        'none',
      );
      const reason = own[0]?.rule ?? (unread.has(f.path) ? 'could not be read' : 'no finding');
      return { path: f.path, risk, reason };
    })
    .sort((a, b) => ORDER.indexOf(b.risk) - ORDER.indexOf(a.risk));
}

function summarize(diff: DiffModel, impact: ImpactMap | null): string {
  if (!impact) return `${diff.files.length} files changed. The impact map could not be built.`;
  const changed = impact.nodes.filter((n) => n.changed).length;
  const mapped = impact.languages.filter((l) => l.status === 'mapped').map((l) => l.label);
  return [
    `${diff.files.length} files changed.`,
    mapped.length
      ? `Impact map of ${mapped.join(', ')}: ${changed} changed declarations, ${impact.nodes.length - changed} neighbours, ${impact.tests.length} related test files.`
      : 'No changed file is in a language the impact map covers.',
  ].join(' ');
}
