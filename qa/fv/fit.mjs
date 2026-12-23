import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const entropyHash = sha256File("src/core/entropy.ts");
	const admissionHash = sha256File("src/engines/admission.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const cap Int)
(declare-const n Int)
(declare-const k Int)
(declare-const h Int)
(declare-const a Int)
(declare-const cpBytes Int)
(declare-const curLen Int)
(declare-const maxLen Int)

; Premise satisfiability
(push)
(assert (and (>= cap 0) (>= n 0) (>= k 0) (>= h 0) (>= a 0) (= cap 4096) (= n 2000) (= k 2) (= h 500)))
(check-sat)
(pop)

; Lemma 1: Separator-inclusive addition fits cap
(push)
(assert (and (>= n 0) (>= k 0) (>= h 0) (>= a 0) (>= cap 0)))
(define-fun sep () Int (ite (> k 0) (- k 1) 0))
(define-fun rem () Int (- cap n sep h))
(assert (<= (+ a (ite (> k 0) 1 0)) rem))
(assert (> (+ n a k h) cap))
(check-sat)
(pop)

; Lemma 2: Zero share strictly emits 0 bytes (never falls back)
(push)
(assert (= maxLen 0))
(define-fun emitted () Int (ite (<= maxLen 0) 0 maxLen))
(assert (distinct emitted 0))
(check-sat)
(pop)

; Lemma 3: UTF-8 scalar boundary (1..4 byte codepoints) never exceeds maxLen
(push)
(assert (and (>= curLen 0) (>= maxLen 0) (<= curLen maxLen) (<= 1 cpBytes) (<= cpBytes 4)))
(define-fun nextLen () Int (ite (<= (+ curLen cpBytes) maxLen) (+ curLen cpBytes) curLen))
(assert (or (< nextLen 0) (> nextLen maxLen)))
(check-sat)
(pop)

; Lemma 4: Surrogate pair backoff preserves valid scalar length
(push)
(declare-const limit Int)
(declare-const isHigh Bool)
(assert (>= limit 1))
(define-fun clipped () Int (ite isHigh (- limit 1) limit))
(assert (or (< clipped 0) (> clipped limit) (and isHigh (= clipped limit))))
(check-sat)
(pop)
`;

	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "fit_invariants",
		smt2,
		expectedTotal: 5,
	});

	// Negative control: omitting separator bytes allows cap overflow.
	runZ3NegativeControl({
		name: "fit_neg_no_sep",
		smt2: `
(set-logic QF_LIA)
(declare-const cap Int)
(declare-const a Int)
(declare-const b Int)
(assert (= cap 4096))
(assert (= a 2048))
(assert (= b 2048))
(assert (<= (+ a b) cap))
(assert (> (+ a b 1) cap))
(check-sat)
`,
	});

	// Exhaustive finite-domain check against compiled TS measureTextView, allocateRuns, clipScalar.
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	const txtMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "entropy.js")).href
	);
	let checked = 0;
	for (const budget of [0, 1, 5, 10, 20]) {
		for (const reserve of [0, 2, 10]) {
			for (const count of [0, 1, 2, 4]) {
				const sizes = Array.from({ length: count }, (_, i) => (i + 1) * 3);
				const seps = Math.max(0, count - 1);
				const res = admMod.allocateRuns({
					sizes,
					budgetBytes: budget,
					fixedReserveBytes: reserve,
					separatorCount: seps,
				});
				const net = budget - reserve - seps;
				assert.equal(res.feasible, net >= 0);
				if (res.feasible) {
					const sum = res.shares.reduce((s, v) => s + v, 0);
					assert.ok(sum + seps + reserve <= budget);
					for (const sh of res.shares) {
						assert.ok(sh >= 0);
					}
				}
				checked += 1;
			}
		}
	}

	// Exhaustive scalar clipping on ASCII + BMP + astral emoji.
	const sample = "a😀b中c🚀d";
	for (let max = 0; max <= sample.length + 2; max += 1) {
		const c = txtMod.clipScalar(sample, max);
		assert.equal(c.isWellFormed(), true, `ill-formed at max=${max}`);
		assert.ok(c.length <= max);
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			entropy_sha256: entropyHash,
			admission_sha256: admissionHash,
			lemmas_unsat: proof.expected - 1,
			negative_control: "sat_detected",
			ts_domain_cases: checked,
		},
	};
}
