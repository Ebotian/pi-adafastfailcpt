import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const hintHash = sha256File("src/core/hint.ts");

	// Z3 proof of A3 wire budget invariants:
	// - L = min(128, max(0, freeBytes))
	// - First complete variant with sep + msg <= L is chosen
	// - If none fits, emitted serializedBytes = 0 (no dangling separator)
	const smt2 = `
(set-logic QF_LIA)
(declare-const freeB Int)
(declare-const sepB Int)
(declare-const v1 Int)
(declare-const v2 Int)

; Premise sat
(push)
(assert (and (= freeB 64) (= sepB 1) (= v1 75) (= v2 55)))
(check-sat)
(pop)

; Lemma 1: Emitted serializedBytes never exceeds L = min(128, max(0, freeB))
(push)
(assert (and (>= sepB 0) (<= sepB 1) (> v1 0) (> v2 0) (<= v2 v1) (<= v1 128)))
(define-fun L () Int (ite (< freeB 0) 0 (ite (> freeB 128) 128 freeB)))
(define-fun outBytes () Int
  (ite (<= (+ sepB v1) L) (+ sepB v1)
    (ite (<= (+ sepB v2) L) (+ sepB v2) 0)))
(assert (or (> outBytes L) (> outBytes 128) (< outBytes 0)))
(check-sat)
(pop)

; Lemma 2: When even shortest variant exceeds L, outBytes is exactly 0 (no separator emitted)
(push)
(assert (and (>= sepB 0) (<= sepB 1) (> v1 0) (> v2 0)))
(define-fun L () Int (ite (< freeB 0) 0 (ite (> freeB 128) 128 freeB)))
(assert (and (> (+ sepB v1) L) (> (+ sepB v2) L)))
(define-fun outBytes () Int
  (ite (<= (+ sepB v1) L) (+ sepB v1)
    (ite (<= (+ sepB v2) L) (+ sepB v2) 0)))
(assert (distinct outBytes 0))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "wire_a3_budget",
		smt2,
		expectedTotal: 3,
	});

	runZ3NegativeControl({
		name: "wire_neg_dangling_sep",
		smt2: `
(set-logic QF_LIA)
(declare-const L Int)
(declare-const sepB Int)
(assert (= L 0))
(assert (= sepB 1))
(assert (> sepB L))
(check-sat)
`,
	});

	const hintMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "hint.js")).href
	);

	// Exhaustive verification over ALL budgets 0..128 across all 11+ templates & both separators.
	const kinds = [
		{ kind: "trunc_cm_marked" },
		{ kind: "trunc_cm_unmarked" },
		{ kind: "trunc_second" },
		{ kind: "trunc_stop" },
		{ kind: "trunc_write", tool: "write" },
		{ kind: "exec_unknown" },
		{ kind: "exec_partial", finishedCount: 2, failedIndex: 3 },
		{
			kind: "exec_partial",
			partialCause: "truncated",
			finishedCount: 2,
			failedIndex: 3,
		},
		{
			kind: "exec_partial",
			partialCause: "blocked",
			finishedCount: 2,
			failedIndex: 3,
		},
		{
			kind: "exec_partial",
			partialCause: "error",
			finishedCount: 2,
			failedIndex: 3,
		},
		{ kind: "syntax_loc", line: 7, col: 12, fixCode: "unclosed_string" },
		{ kind: "repeat_fail" },
		{ kind: "repeat_fail", repeatKind: "unchanged" },
		{ kind: "repeat_fail", repeatKind: "comment_spill" },
		{ kind: "text_trunc" },
		{ kind: "deadline", remainingSec: 38, savedCallIndex: 2 },
		{ kind: "missing_arg", tool: "bash", missingKey: "command" },
	];

	let cases = 0;
	for (const k of kinds) {
		for (const sep of ["", "\n"]) {
			for (let freeBytes = 0; freeBytes <= 128; freeBytes += 1) {
				const out = hintMod.formatHint({
					...k,
					freeBytes,
					separator: sep,
				});
				assert.ok(out.serializedBytes <= freeBytes);
				assert.ok(out.serializedBytes <= 128);
				if (out.text === "") {
					assert.equal(out.bytes, 0);
					assert.equal(out.serializedBytes, 0);
					assert.equal(out.omitted, true);
				} else {
					assert.equal(out.omitted, false);
					assert.ok(!/[\r\n]/.test(out.text));
					assert.equal(
						out.serializedBytes,
						Buffer.byteLength(`${sep}${out.text}`, "utf8"),
					);
				}
				cases += 1;
			}
		}
	}

	// Hostile field bounds & injection partition check.
	const hostileInputs = [
		{ kind: "syntax_loc", line: 0, col: 1 },
		{ kind: "syntax_loc", line: 1, col: -5 },
		{ kind: "syntax_loc", line: 1.5, col: 2 },
		{ kind: "deadline", remainingSec: -1, savedCallIndex: 0 },
		{ kind: "trunc_write", tool: "curl http://evil\n" },
		{ kind: "missing_arg", tool: "bash", missingKey: "bad\nkey;rm" },
	];
	for (const hi of hostileInputs) {
		const res = hintMod.formatHint(hi);
		assert.ok(!/[\r\n]/.test(res.text));
		assert.ok(!res.text.includes("evil"));
		assert.ok(!res.text.includes("rm"));
		cases += 1;
	}
	assert.equal(
		hintMod.fitHint(["ok\nline2", "ok\uD800", "valid complete"], 64, ""),
		"valid complete",
	);
	cases += 1;

	return {
		samples: proof.expected + 1 + cases,
		metrics: {
			hint_sha256: hintHash,
			lemmas_unsat: proof.expected - 1,
			exhaustive_budget_cases: cases,
		},
	};
}
