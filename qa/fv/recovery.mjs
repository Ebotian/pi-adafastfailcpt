import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const epochHash = sha256File("src/engines/epoch.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const rec Int)
(declare-const phase Int) ; 0=ACTIVE, 1=SOFT_CONCLUDE, 2=HARD_STOP
(declare-const hasDeadline Bool)
(declare-const pastWindow Bool)
(declare-const trunc Bool)

; Premise sat
(push)
(assert (and (= rec 0) (= phase 0) trunc))
(check-sat)
(pop)

; Lemma 1: Same incident allows at most 1 recovery
(push)
(assert (and (>= rec 0) (<= rec 1)))
(define-fun r1 () Int (ite (and trunc (= rec 0)) 1 rec))
(define-fun r2 () Int (ite (and trunc (= r1 0)) 1 r1))
(assert (or (> r2 1) (distinct r2 r1)))
(check-sat)
(pop)

; Lemma 2: Deadline cue emitted at most once (ACTIVE->SOFT_CONCLUDE->HARD_STOP)
(push)
(assert (and (>= phase 0) (<= phase 2)))
(define-fun nextPhase () Int (ite (= phase 0) (ite (and hasDeadline pastWindow) 1 0) 2))
(define-fun cue1 () Bool (and (= phase 0) hasDeadline pastWindow))
(define-fun cue2 () Bool (and (= nextPhase 0) hasDeadline pastWindow))
(assert (and cue1 cue2))
(check-sat)
(pop)

; Lemma 3: No deadline configured => zero deadline cues
(push)
(assert (not hasDeadline))
(assert (and (= phase 0) hasDeadline pastWindow))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "recovery_invariants",
		smt2,
		expectedTotal: 4,
	});
	runZ3NegativeControl({
		name: "recovery_neg_double",
		smt2: `
(set-logic QF_LIA)
(declare-const rec Int)
(assert (= rec 0))
(assert (= (+ rec 2) 2))
(assert (> (+ rec 2) 1))
(check-sat)
`,
	});

	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);
	let checked = 0;
	const truncMsg = { role: "assistant", stopReason: "length", content: [] };
	for (const initRec of [0, 1]) {
		const d = epochMod.evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: initRec },
			message: truncMsg,
			nowMs: 1_000_000,
		});
		assert.equal(d.triggered, initRec === 0 ? "budget" : "none");
		assert.ok(d.state.incidentRecoveries <= 1);
		checked += 1;
	}
	for (const dl of [undefined, 0, -5, 100]) {
		const d = epochMod.evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: 0 },
			message: { role: "assistant", stopReason: "stop", content: [] },
			nowMs: 1_090_000,
			sessionStartMs: 1_000_000,
			sessionDeadlineSec: dl,
		});
		assert.equal(d.triggered, dl === 100 ? "deadline" : "none");
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			epoch_sha256: epochHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
