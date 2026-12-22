#!/usr/bin/env bash
# Runs the built command on a small repository, as a caller would.
set -euo pipefail

bundle="$(cd "$(dirname "$0")/.." && pwd)/out-headless/pr-lens-review.cjs"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# Alone in a folder: the file must need nothing beside it.
cp "$bundle" "$work/pr-lens-review.cjs"
repo="$work/repo"

in_repo() {
  git -C "$repo" -c user.name=T -c user.email=t@example.invalid -c commit.gpgsign=false "$@"
}
commit() {
  in_repo add -A
  in_repo commit -qm x
  in_repo rev-parse HEAD
}

git init -q "$repo"
printf 'export function a() {\n  return 1;\n}\n' >"$repo/a.ts"
printf "import { a } from './a';\nexport function b() {\n  return a();\n}\n" >"$repo/b.ts"
base="$(commit)"
printf 'export function a() {\n  return 2;\n}\n' >"$repo/a.ts"
printf "id = '%s%s'\n" AKIA IOSFODNN7EXAMPLE >"$repo/key.txt"
head="$(commit)"

review() {
  node "$work/pr-lens-review.cjs" --repo "$repo" --base "$base" --head "$head" "$@"
}

review | tail -n 1 | HEAD_SHA="$head" node -e '
  const assert = require("node:assert");
  const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  assert.equal(report.schema, "pr-lens.review/v1");
  assert.equal(report.head_sha, process.env.HEAD_SHA);
  assert.equal(report.status, "complete");
  assert.deepEqual(
    report.findings.map((f) => `${f.rank} ${f.rule} ${f.path}`),
    ["1 secret-in-diff key.txt", "2 untested-impact a.ts"],
  );
'

for max in 1.5 0 51 x; do
  code=0
  review --max-findings "$max" >/dev/null 2>&1 || code=$?
  if [ "$code" -ne 2 ]; then
    echo "--max-findings $max: expected exit code 2, got $code" >&2
    exit 1
  fi
done
echo 'The headless build works.'
