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
(declare-const hard Bool)
(declare-const softStop Bool)
(declare-const recent Bool)
(declare-const legacy Bool)

; Premise sat
(push)
(assert (and softStop recent (not hard) (not legacy)))
(check-sat)
(pop)

; Lemma 1: By default (not legacy), recent progress suppresses soft termination
(push)
(define-fun kill () Bool (or hard (and softStop (or legacy (not recent)))))
(assert (and kill recent (not hard) (not legacy)))
(check-sat)
(pop)

; Lemma 2: Explicit hard cap always terminates regardless of recent progress
(push)
(define-fun kill () Bool (or hard (and softStop (or legacy (not recent)))))
(assert (and hard (not kill)))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "risk_invariants",
		smt2,
		expectedTotal: 3,
	});
	runZ3NegativeControl({
		name: "risk_neg_wall_kill_active",
		smt2: `
(set-logic QF_LIA)
(declare-const hard Bool)
(declare-const softStop Bool)
(declare-const recent Bool)
(assert (and (not hard) softStop recent))
(assert (or hard softStop))
(check-sat)
`,
	});

	const hazMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "hazard.js")).href
	);
	let checked = 0;
	for (const hard of [false, true]) {
		for (const recent of [false, true]) {
			for (const legacy of [false, true]) {
				let s = hazMod.createHazardStreamState(0);
				for (let i = 0; i <= 1100; i += 1) {
					s = hazMod.recordChunkInterval(s, 1000 * i);
				}
				const nowMs = recent ? 1_100_000 : 1_160_000;
				const ev = hazMod.evaluateSurvivalState({
					command: "make",
					stream: s,
					nowMs,
					...(hard ? { hardCaps: { maxBashSec: 600 } } : {}),
					policyOverride: { legacyWallKillWhileActive: legacy },
				});
				if (hard) {
					assert.equal(ev.phase, "terminate");
					assert.equal(ev.reason, "hard_cap");
				} else if (recent && !legacy) {
					assert.notEqual(ev.phase, "terminate");
				} else {
					assert.equal(ev.phase, "terminate");
				}
				checked += 1;
			}
		}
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
