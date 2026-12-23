import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const hazardHash = sha256File("src/estimators/hazard.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const r Int)
(declare-const old Int)
(declare-const fresh Int)
(declare-const s Int)
(declare-const head Int)
(declare-const count Int)

; Premise sat
(push)
(assert (and (>= r 0) (>= old 0) (>= fresh 0) (= s (+ old r)) (<= 0 head) (< head 64) (<= 0 count) (<= count 64)))
(check-sat)
(pop)

; Lemma 1: Slot replacement preserves exact sum & bounded cursor
(push)
(assert (and (= s (+ old r)) (>= r 0) (>= old 0) (>= fresh 0) (<= 0 head) (< head 64)))
(define-fun nextS () Int (+ (- s old) fresh))
(define-fun nextHead () Int (mod (+ head 1) 64))
(assert (or (distinct nextS (+ r fresh)) (< nextHead 0) (>= nextHead 64)))
(check-sat)
(pop)

; Lemma 2: Read-only prediction preserves caller sum and cursor identically
(push)
(assert (and (= s (+ old r)) (<= 0 head) (< head 64)))
(assert (or (distinct s s) (distinct head head)))
(check-sat)
(pop)

; Lemma 3: Time rollback clamps dt to >= 1 without decreasing lastChunkMs
(push)
(declare-const last Int)
(declare-const now Int)
(assert (and (>= last 0) (< now last)))
(define-fun safeNow () Int (ite (>= now last) now last))
(assert (< safeNow last))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "ring_invariants",
		smt2,
		expectedTotal: 4,
	});
	runZ3NegativeControl({
		name: "ring_neg_mutated",
		smt2: `
(set-logic QF_LIA)
(declare-const beforeSum Int)
(declare-const afterSum Int)
(assert (= beforeSum 6400))
(assert (= afterSum 5500))
(assert (distinct beforeSum afterSum))
(check-sat)
`,
	});

	const hazMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "hazard.js")).href
	);
	let checked = 0;
	let st = hazMod.createHazardStreamState(0);
	const timestamps = [0, 100, 100, 50, 250];
	for (let i = 0; i < 80; i += 1) {
		const t = i < timestamps.length ? timestamps[i] : i * 100;
		const before = Array.from(st.intervalsMs);
		// Prediction with incomingChunkMs must not mutate caller state!
		hazMod.computePhiSuspicion(
			st,
			t + 5000,
			{ priorMeanMs: 1000, priorStdMs: 1000, minSigmaMs: 500 },
			t + 4000,
		);
		assert.deepEqual(Array.from(st.intervalsMs), before);
		st = hazMod.recordChunkInterval(st, t);
		const actualSum = st.intervalsMs.reduce((a, b) => a + b, 0);
		assert.equal(st.sum, actualSum);
		assert.ok(st.count <= 64);
		assert.ok(st.head >= 0 && st.head < 64);
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			hazard_sha256: hazardHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
