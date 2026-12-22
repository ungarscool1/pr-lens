import { parseArgs } from 'node:util';
import { execFileRunner } from '../main/exec/exec';
import { Report } from './report';
import { reviewLocal } from './review';

const USAGE = 'usage: pr-lens-review --repo <dir> --base <sha> --head <sha> [--max-findings <n>]';

/** The report is the last line of stdout. Exit codes: 0 usable, 1 failed (see errors), 2 usage. */
async function main(): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        repo: { type: 'string' },
        base: { type: 'string' },
        head: { type: 'string' },
        'max-findings': { type: 'string', default: '20' },
      },
    }));
  } catch {
    values = null;
  }
  const max = values?.['max-findings'] ?? '';
  const maxFindings = /^\d{1,2}$/.test(max) ? Number(max) : 0;
  if (!values?.repo || !values.base || !values.head || !(maxFindings >= 1 && maxFindings <= 50)) {
    console.error(USAGE);
    return 2;
  }
  const report = await reviewLocal(execFileRunner, {
    repo: values.repo,
    base: values.base,
    head: values.head,
    maxFindings,
  });
  process.stdout.write(`${JSON.stringify(Report.parse(report))}\n`);
  return report.status === 'failed' ? 1 : 0;
}

void main().then((code) => {
  process.exitCode = code;
});
