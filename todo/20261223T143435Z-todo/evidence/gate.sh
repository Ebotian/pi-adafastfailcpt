#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
phase=${1:?expected pre, sync or post}
case "$phase" in pre|sync|post) ;; *) exit 2 ;; esac
if [[ "$phase" != post && "${2:-}" == report.pdf ]]; then exit 2; fi
flags=(--input "phase=$phase" --input strict=true)
typst eval --in main.typ "${flags[@]}" '{
  let r = query(<check-report>).first().value
  if not r.ok { panic((r.errors + r.warnings).join("\n")) }
  r
}' --pretty && {
  if [[ -n "${2:-}" ]]; then typst compile main.typ "${flags[@]}" "$2"; fi
}
