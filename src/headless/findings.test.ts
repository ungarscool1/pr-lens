import { describe, expect, it } from 'vitest';
import { buildDiffModel } from '../main/diff/parse';
import { mergeMaps } from '../main/impact/service';
import { deriveFindings } from './findings';

describe('deriveFindings', () => {
  it('drops only the finding that cannot fit the report', () => {
    const line = `+k = 'AKIA${'IOSFODNN7EXAMPLE'}'`;
    const patch = ['a'.repeat(5000), 'b']
      .map((p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -0,0 +1 @@\n${line}\n`)
      .join('');
    const { findings, invalid } = deriveFindings(buildDiffModel(patch, []), mergeMaps([], []), 20);
    expect(findings.map((f) => [f.rank, f.path])).toEqual([[1, 'b']]);
    expect(invalid).toBe(1);
  });
});
