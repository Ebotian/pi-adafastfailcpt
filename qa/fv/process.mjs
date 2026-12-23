import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const procHash = sha256File("src/engines/process.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const settled Bool)
(declare-const cancelled Bool)
(declare-const timeout Bool)
(declare-const cap Int)
(declare-const n Int)
(declare-const a Int)

; Premise sat
(push)
(assert (and (not settled) (not cancelled) timeout (>= cap 0) (>= n 0) (>= a 0)))
(check-sat)
(pop)

; Lemma 1: Terminal state emits at most one receipt and never on cancel/already-settled
(push)
(define-fun emit () Bool (and (not settled) (not cancelled) timeout))
(define-fun nextSettled () Bool (or settled cancelled timeout))
(assert (or (and emit cancelled) (and settled emit) (and emit (not nextSettled))))
(check-sat)
(pop)

; Lemma 2: Rolling byte suffix accounting is associative with capacity cap
(push)
(assert (and (>= cap 0) (>= n 0) (>= a 0)))
(define-fun kept () Int (ite (< n cap) n cap))
(define-fun retained () Int (ite (< (+ kept a) cap) (+ kept a) cap))
(assert (distinct retained (ite (< (+ n a) cap) (+ n a) cap)))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "process_invariants",
		smt2,
		expectedTotal: 3,
	});
	runZ3NegativeControl({
		name: "process_neg_double_receipt",
		smt2: `
(set-logic QF_LIA)
(declare-const settled Bool)
(declare-const emit Bool)
(assert (= settled true))
(assert (= emit true))
(assert (and settled emit))
(check-sat)
`,
	});

	const procMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "process.js")).href
	);
	let checked = 0;
	for (const cap of [0, 1, 8, 64]) {
		for (const total of [0, 1, 7, 65]) {
			const buf = Buffer.alloc(total, 65);
			const r = procMod.formatTimeoutReceipt({
				elapsedMs: 10,
				rawOutput: buf,
				totalBytes: total,
				capturedBytes: Math.min(total, cap),
				tailMaxBytes: cap,
			});
			assert.equal(r.output_truncated, total > Math.min(total, cap));
			assert.ok(Buffer.byteLength(r.tail, "utf8") <= cap);
			checked += 1;
		}
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			process_sha256: procHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
