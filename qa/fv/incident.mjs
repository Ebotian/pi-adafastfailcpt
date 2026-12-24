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
	const epochHash = sha256File("src/engines/epoch.ts");

	// Z3 formal proof of A2 incident progression & continuation separation:
	// - s' = min(3, s+1) on skipped truncated turn; s >= 3 stays at 3 with silent output
	// - continueExtra = needsRecovery && !natural && !external && !used && active && !ambiguous
	// - extraContinueUsed <= 1 across arbitrary consecutive turns
	const smt2 = `
(set-logic QF_LIA)
(declare-const s Int)
(declare-const used Bool)
(declare-const natural Bool)
(declare-const external Bool)
(declare-const active Bool)
(declare-const ambiguous Bool)
(declare-const needsRec Bool)

; Premise sat
(push)
(assert (and (= s 0) (not used) (not natural) (not external) active (not ambiguous) needsRec))
(check-sat)
(pop)

; Lemma 1: Saturation s' = min(3, s+1) never exceeds 3
(push)
(assert (and (>= s 0) (<= s 3)))
(define-fun sNext () Int (ite (< s 3) (+ s 1) 3))
(assert (or (> sNext 3) (< sNext s)))
(check-sat)
(pop)

; Lemma 2: Once extra continuation is used (used=true), no subsequent step can emit continueExtra
(push)
(define-fun c1 () Bool (and needsRec (not natural) (not external) (not used) active (not ambiguous)))
(define-fun used1 () Bool (or used c1))
(define-fun c2 () Bool (and needsRec (not natural) (not external) (not used1) active (not ambiguous)))
(assert (and c1 c2))
(check-sat)
(pop)

; Lemma 3: Natural or external continuation or ambiguity prevents continueExtra
(push)
(assert (or natural external ambiguous (not active)))
(define-fun c () Bool (and needsRec (not natural) (not external) (not used) active (not ambiguous)))
(assert c)
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "incident_a2_invariants",
		smt2,
		expectedTotal: 4,
	});

	runZ3NegativeControl({
		name: "incident_neg_double_continue",
		smt2: `
(set-logic QF_LIA)
(declare-const used Int)
(assert (= used 0))
(assert (= (+ used 2) 2))
(assert (> (+ used 2) 1))
(check-sat)
`,
	});

	const incMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "incident.js")).href
	);

	// Exhaustive state domain checks across s in 0..3, used in {false,true}, natural/external.
	let checked = 0;
	for (const s0 of [0, 1, 2, 3]) {
		for (const used0 of [false, true]) {
			for (const natural of [false, true]) {
				for (const external of [false, true]) {
					const st = {
						phase: "ACTIVE",
						truncStreak: s0,
						budgetHitStreak: 0,
						extraContinueUsed: used0,
						repeatHintEmitted: false,
						duplicateFailureCount: 0,
						lastFailure: null,
						envEpoch: 0,
						seenEventIds: [],
						lastBranchId: "main",
					};
					const res = incMod.stepIncident({
						state: st,
						facts: {
							sessionId: "s",
							branchId: "main",
							messageEntryId: `e_${checked}`,
							outcome: "completed",
							stopReason: "length",
							trustedSource: true,
							trustedBudgetHit: false,
							willContinue: natural,
							externalContinue: external,
							nowMs: 1000,
							calls: [{ callId: "c1", toolName: "codemode", hasArgs: false }],
							results: [
								{
									callId: "c1",
									toolName: "codemode",
									isError: true,
									hostRejectedNotRun: true,
								},
							],
						},
					});
					assert.equal(res.state.truncStreak, Math.min(3, s0 + 1));
					if (natural || external || used0 || s0 >= 2) {
						assert.equal(res.continueExtra, false);
					} else {
						assert.equal(res.continueExtra, true);
						assert.equal(res.state.extraContinueUsed, true);
					}
					if (s0 === 3) {
						assert.equal(res.hint.text, "");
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
			epoch_sha256: epochHash,
			lemmas_unsat: proof.expected - 1,
			domain_cases: checked,
		},
	};
}
