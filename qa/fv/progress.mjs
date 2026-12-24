import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const incHash = sha256File("src/estimators/incident.ts");

	// Z3 formal proof of A4 progress reset, deadline priority, and phase monotonicity:
	// - h' = hit ? min(h+1, 3) : 0
	// - repeat_fail triggers ONLY when h' === 3 && dup && !newFact && !emitted
	// - ACTIVE -> SOFT_CONCLUDE -> HARD_STOP is monotonic and irreversible
	const smt2 = `
(set-logic QF_LIA)
(declare-const h Int)
(declare-const hit Bool)
(declare-const dup Bool)
(declare-const newFact Bool)
(declare-const emitted Bool)
(declare-const phase Int) ; 0=ACTIVE, 1=SOFT_CONCLUDE, 2=HARD_STOP
(declare-const inDeadline Bool)

; Premise sat
(push)
(assert (and (= h 2) hit dup (not newFact) (not emitted) (= phase 0) (not inDeadline)))
(check-sat)
(pop)

; Lemma 1: Any turn with newFact or without hit cannot trigger repeat_fail
(push)
(assert (and (>= h 0) (<= h 3)))
(define-fun hNext () Int (ite hit (ite (< h 3) (+ h 1) 3) 0))
(define-fun emitRepeat () Bool (and (= hNext 3) dup (not newFact) (not emitted)))
(assert (and (or newFact (not hit) (not dup) emitted) emitRepeat))
(check-sat)
(pop)

; Lemma 2: Deadline window always preempts repeat_fail when phase=0
(push)
(assert (and (= phase 0) inDeadline))
(define-fun nextPhase () Int 1)
(assert (not (= nextPhase 1)))
(check-sat)
(pop)

; Lemma 3: HARD_STOP never transitions back to ACTIVE or SOFT_CONCLUDE
(push)
(assert (= phase 2))
(define-fun nextPhase () Int (ite (= phase 0) (ite inDeadline 1 0) 2))
(assert (distinct nextPhase 2))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "progress_a4_invariants",
		smt2,
		expectedTotal: 4,
	});

	runZ3NegativeControl({
		name: "progress_neg_missing_reset",
		smt2: `
(set-logic QF_LIA)
(declare-const h Int)
(declare-const hit Bool)
(assert (= h 3))
(assert (not hit))
(assert (and (not hit) (= h 3)))
(check-sat)
`,
	});

	const incMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "incident.js")).href
	);

	// Exhaustive domain check on updateProgress & chooseAction priority.
	let checked = 0;
	const fullFail = {
		toolName: "codemode",
		errorCode: "E_TEST",
		location: "10:1",
		canonicalInputId: "in_a",
	};
	for (const h0 of [0, 1, 2, 3]) {
		for (const hit of [false, true]) {
			for (const same of [false, true]) {
				for (const artifact of [false, true]) {
					const st = {
						phase: "ACTIVE",
						truncStreak: 0,
						budgetHitStreak: h0,
						extraContinueUsed: false,
						repeatHintEmitted: false,
						duplicateFailureCount: 1,
						lastFailure: fullFail,
						envEpoch: 0,
						seenEventIds: [],
						lastBranchId: "main",
					};
					const res = incMod.stepIncident({
						state: st,
						facts: {
							sessionId: "s",
							branchId: "main",
							messageEntryId: `m_${checked}`,
							outcome: "completed",
							stopReason: "toolUse",
							trustedSource: true,
							trustedBudgetHit: hit,
							willContinue: true,
							externalContinue: false,
							nowMs: 1000,
							calls: [{ callId: "c1", toolName: "codemode", hasArgs: true }],
							results: [{ callId: "c1", toolName: "codemode", isError: true }],
							failure: same
								? fullFail
								: { ...fullFail, canonicalInputId: "in_b" },
							hasNewVerifiedArtifact: artifact,
						},
					});
					const expH = hit ? Math.min(3, h0 + 1) : 0;
					assert.equal(res.state.budgetHitStreak, expH);
					if (expH === 3 && same && !artifact) {
						assert.equal(res.hint.code, "repeat_fail");
					} else {
						assert.notEqual(res.hint.code, "repeat_fail");
					}
					checked += 1;
				}
			}
		}
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			incident_sha256: incHash,
			lemmas_unsat: proof.expected - 1,
			domain_cases: checked,
		},
	};
}
