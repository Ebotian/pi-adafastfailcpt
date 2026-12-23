import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const wdHash = sha256File("src/engines/watchdog.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const n Int)
(declare-const k Int)

; Premise sat
(push)
(assert (and (>= n 0) (>= k 0) (<= k n)))
(check-sat)
(pop)

; Lemma 1: Head/tail preview partition is disjoint and conserves total_calls (including n=0)
(push)
(assert (and (>= n 0) (>= k 0) (<= k n)))
(define-fun hd () Int (div (+ k 1) 2))
(define-fun tl () Int (div k 2))
(assert (or (> hd (- n tl)) (distinct (+ hd tl (- n k)) n)))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "summary_invariants",
		smt2,
		expectedTotal: 2,
	});
	runZ3NegativeControl({
		name: "summary_neg_overlap",
		smt2: `
(set-logic QF_LIA)
(declare-const n Int)
(declare-const hd Int)
(declare-const tl Int)
(assert (= n 3))
(assert (= hd 2))
(assert (= tl 2))
(assert (> (+ hd tl) n))
(check-sat)
`,
	});

	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	let checked = 0;
	for (const n of [0, 1, 2, 5, 50, 301]) {
		const calls = Array.from({ length: n }, (_, i) => ({
			id: `c${i}`,
			name: "read",
			status: i === n - 1 ? "cancelled" : "ok",
		}));
		const s = wdMod.formatCodemodeSummary({ calls }, undefined, {
			maxBytes: 2048,
		});
		assert.ok(s !== null, `null summary for n=${n}`);
		const p = JSON.parse(s);
		assert.equal(p.script_timeout_ms, undefined, "no fabricated timeout");
		assert.equal(p.completed_calls.length + p.omitted_calls, p.total_calls);
		assert.equal(p.total_calls, n);
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			watchdog_sha256: wdHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
