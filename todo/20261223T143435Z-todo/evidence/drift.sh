#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
plan=$PWD
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
typst eval --in main.typ --input phase=pre --input strict=true '{
  let r = query(<check-report>).first().value
  if not r.ok { panic((r.errors + r.warnings).join("\n")) }
  query(<module>).map(m => m.value)
}' > "$scratch/target.json"
cd ../..
node "$plan/evidence/graph.mjs" "$scratch/target.json" > "$scratch/current.json"
echo "Matched TypeScript declarations and direct edges."
