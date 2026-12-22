import type { DiffLine, DiffModel } from '../shared/diff';
import type { ImpactMap, ImpactNode } from '../shared/impact';
import type { Category, Severity } from '../shared/review';
import { rankNotes } from '../main/review/rank';
import { redactSecrets } from '../main/review/secrets';
import { noteIdentity } from '../main/review/validate';
import type { ValidNote } from '../main/review/validate';
import { ReportFinding } from './report';

/** This many places outside the change call one changed declaration: worth a look by itself. */
const WIDE_IMPACT_CALLERS = 5;
const CALLERS_NAMED = 5;
/** Names come from the repository and can be any length. */
const MAX_NAME = 80;

interface Draft {
  rule: string;
  path: string;
  fid: string;
  line: DiffLine;
  severity: Severity;
  confidence: number;
  category: Category;
  title: string;
  body: string;
}

/** Cuts to `max` UTF-16 units, as the schema counts, and never through a character. */
const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;

/** Findings that need no model: likely secrets on added lines, and what the impact map shows. */
export function deriveFindings(
  diff: DiffModel,
  impact: ImpactMap,
  max: number,
): { findings: ReportFinding[]; omitted: number; invalid: number } {
  const drafts = [...secretFindings(diff), ...impactFindings(diff, impact)];
  const rules = new Map<string, string>();
  const notes = drafts.map((d): ValidNote => {
    const id = noteIdentity(d.path, `${d.rule}:${d.category}`, d.line.text);
    rules.set(id, d.rule);
    const line = d.line.new ?? d.line.old ?? 1;
    return {
      id,
      source: 'ai',
      fid: d.fid,
      path: d.path,
      side: d.line.kind === 'del' ? 'LEFT' : 'RIGHT',
      startLineId: d.line.id,
      endLineId: d.line.id,
      startLine: line,
      endLine: line,
      fileLevel: false,
      severity: d.severity,
      category: d.category,
      title: clip(d.title, 200),
      body: clip(d.body, 2000),
      refs: [],
      confidence: d.confidence,
      repaired: false,
    };
  });
  const { kept, cut } = rankNotes(notes, max);
  const findings = kept
    .map((n, i) => ({
      id: n.id.replace(/^ai-/, 'det-'),
      rule: rules.get(n.id) ?? 'unknown',
      rank: i + 1,
      score: n.score,
      severity: n.severity,
      confidence: n.confidence,
      category: n.category,
      path: n.path,
      anchor: {
        side: n.side,
        start_line: n.startLine,
        end_line: n.endLine,
        line_id: n.startLineId,
      },
      title: n.title,
      body: n.body,
    }))
    // One finding the schema refuses (a path can be too long) must not cost the others.
    .filter((f) => ReportFinding.safeParse(f).success)
    .map((f, i) => ({ ...f, rank: i + 1 }));
  return {
    omitted: cut.filter((c) => c.reason === 'over the note cap').length,
    invalid: kept.length - findings.length,
    findings,
  };
}

/** The kind is reported, never the text: a report must not carry the secret any further. */
function secretFindings(diff: DiffModel): Draft[] {
  return diff.files.flatMap((f) =>
    f.hunks
      .flatMap((h) => h.lines)
      .filter((l) => l.kind === 'add')
      .flatMap((line) =>
        // UTF-16 text has a NUL beside every ASCII letter.
        [...new Set(redactSecrets(line.text.replaceAll('\0', '')).kinds)].map((kind): Draft => {
          const guess = kind === 'assigned-secret';
          return {
            rule: 'secret-in-diff',
            path: f.path,
            fid: f.fid,
            line,
            severity: guess ? 'medium' : 'high',
            confidence: guess ? 0.5 : 0.9,
            category: 'security',
            title: `This added line looks like it holds a secret (${kind})`,
            body: 'If it is real, revoke it: it stays in the history even once the line is gone.',
          };
        }),
      ),
  );
}

/** A removed line that was rewritten is better shown on the line that took its place. */
function replacement(lines: readonly DiffLine[], i: number): DiffLine | null {
  let at = i;
  while (lines[at]?.kind === 'del') at++;
  const line = lines[at];
  return at > i && line?.kind === 'add' ? line : null;
}

/** A name can be a secret too, so it is masked before it is cut. */
const label = (n: ImpactNode): string =>
  clip(redactSecrets(n.container ? `${n.container}.${n.name}` : n.name).text, MAX_NAME);

function impactFindings(diff: DiffModel, impact: ImpactMap): Draft[] {
  const nodes = new Map(impact.nodes.map((n) => [n.id, n]));
  const tested = new Set(impact.tests.flatMap((t) => t.relatedNodeIds));
  const lines = new Map(
    diff.files.flatMap((f) =>
      f.hunks.flatMap((h) =>
        h.lines.map((line, i) => [line.id, { f, line: replacement(h.lines, i) ?? line }] as const),
      ),
    ),
  );
  return impact.nodes.flatMap((node): Draft[] => {
    const at = node.anchorLineId ? lines.get(node.anchorLineId) : undefined;
    if (!node.changed || node.test || !at) return [];
    const callers = [
      ...new Set(impact.edges.filter((e) => e.to === node.id).map((e) => e.from)),
    ].flatMap((id) => {
      const caller = nodes.get(id);
      return caller && !caller.changed && !caller.test ? [caller] : [];
    });
    if (!callers.length) return [];
    const named = callers
      .slice(0, CALLERS_NAMED)
      .map((c) => `${label(c)} (${c.path}:${c.startLine})`)
      .join(', ');
    const more =
      callers.length > CALLERS_NAMED ? ` and ${callers.length - CALLERS_NAMED} more` : '';
    const wide = callers.length >= WIDE_IMPACT_CALLERS;
    const untested = !tested.has(node.id);
    if (!wide && !untested) return [];
    return [
      {
        rule: untested ? 'untested-impact' : 'wide-impact',
        path: at.f.path,
        fid: at.f.fid,
        line: at.line,
        severity: wide ? 'medium' : 'low',
        // A call graph shows where to look. It does not show that anything is wrong there.
        confidence: 0.4,
        category: untested ? 'missing_tests' : 'behavior_change',
        title: untested
          ? `${label(node)} changed, has callers outside this change, and no test calls it directly`
          : `${label(node)} changed and has ${callers.length} callers outside this change`,
        body: `Callers to check: ${named}${more}.`,
      },
    ];
  });
}
