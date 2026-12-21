import type { Exec } from '../main/exec/exec';
import { analyzeImpact } from '../main/impact/analysis';
import { createImpactService } from '../main/impact/service';
import { buildDiffModel } from '../main/diff/parse';
import type { DiffModel } from '../shared/diff';
import { AppError } from '../shared/errors';
import type { ImpactMap } from '../shared/impact';
import type { Risk } from '../shared/review';
import { DEFAULT_NOISE_GLOBS } from '../shared/settings';
import type { Target } from '../shared/subject';
import { version } from '../../package.json';
import { deriveFindings } from './findings';
import { createLocalGit } from './local-git';
import type { LocalGit } from './local-git';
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
    const diff = buildDiffModel(await git.diff(base, head), DEFAULT_NOISE_GLOBS);
    const impact = await impactOf(git, base, head, diff, report);
    const { findings, omitted } = deriveFindings(diff, impact, input.maxFindings);
    report.findings = findings;
    report.omitted_findings = omitted;
    report.files = fileRisks(diff, findings);
    report.summary = summarize(diff, impact);
  } catch (err) {
    report.status = 'failed';
    report.errors.push(AppError.from(err).toJSON());
  }
  return report;
}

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
  const service = createImpactService({
    git: {
      treeEntries: (_repo, sha) => git.tree(sha),
      sourceFiles: (_repo, _sha, entries) => git.read(entries),
      worktree: () => Promise.reject(new AppError('INTERNAL')),
    },
    review: { loaded: () => ({ target, diff }) },
    // The caller keys results by commit; a run is cheap and holds nothing between two of them.
    cache: { getImpact: async () => null, putImpact: async () => undefined },
    analyze: async (i) => analyzeImpact(i),
    servers: { paths: () => ({}), run: () => Promise.reject(new AppError('INTERNAL')) },
  });
  const impact = await service.get(target.key);
  for (const l of impact.languages) {
    if (l.status === 'mapped') continue;
    report.status = 'partial';
    report.errors.push({
      code: 'LANGUAGE_NOT_MAPPED',
      message: `Changes in ${l.label} are not in the impact map.`,
    });
  }
  return impact;
}

function fileRisks(diff: DiffModel, findings: ReportFinding[]): Report['files'] {
  return diff.files
    .map((f) => {
      const own = findings.filter((x) => x.path === f.path);
      const risk = own.reduce<Risk>(
        (max, x) => (ORDER.indexOf(x.severity) > ORDER.indexOf(max) ? x.severity : max),
        'none',
      );
      const reason = own[0]?.rule ?? (f.noise === null ? 'no finding' : `not reviewed: ${f.noise}`);
      return { path: f.path, risk, reason };
    })
    .sort((a, b) => ORDER.indexOf(b.risk) - ORDER.indexOf(a.risk));
}

function summarize(diff: DiffModel, impact: ImpactMap): string {
  const changed = impact.nodes.filter((n) => n.changed).length;
  const mapped = impact.languages.filter((l) => l.status === 'mapped').map((l) => l.label);
  return [
    `${diff.files.length} files changed.`,
    mapped.length
      ? `Impact map of ${mapped.join(', ')}: ${changed} changed declarations, ${impact.nodes.length - changed} neighbours, ${impact.tests.length} related test files.`
      : 'No changed file is in a language the impact map covers.',
  ].join(' ');
}
