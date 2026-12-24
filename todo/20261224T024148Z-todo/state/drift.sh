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
graph="$plan/../20261223T143435Z-todo/evidence/graph.mjs"
node - "$scratch" <<'JS'
const fs=require('node:fs'),base=process.argv[2];
const spec=JSON.parse(fs.readFileSync(base+"/target.json","utf8"));
const item=spec.find(x=>x.id==="ctx").fns.find(f=>f.name==="handleTurnEnd");
if(!item.deps.includes("epoch::planTurnBoundary")) throw Error("missing control edge");
item.deps=item.deps.filter(d=>d!=="epoch::planTurnBoundary");
fs.writeFileSync(base+"/negative.json",JSON.stringify(spec));
JS
if node "$graph" "$scratch/negative.json" >/dev/null 2>"$scratch/check"; then
  echo "Missing call edge went undetected" >&2
  exit 1
fi
grep -q 'actual .*handleTurnEnd.*planTurnBoundary' "$scratch/check"
node "$graph" "$scratch/target.json" > "$scratch/current.json"
echo "Matched TypeScript declarations and direct edges."
