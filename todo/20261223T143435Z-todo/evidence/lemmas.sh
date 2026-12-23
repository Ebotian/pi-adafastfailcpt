#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out=$(z3 -smt2 invariants.smt2)
printf '%s\n' "$out"
[[ $(grep -c '^(check-sat)' invariants.smt2) == 11 ]]
[[ $(printf '%s\n' "$out" | grep -cx unsat) == 11 ]]
[[ $(printf '%s\n' "$out" | wc -l) == 11 ]]
