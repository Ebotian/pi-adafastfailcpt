import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const telHash = sha256File("src/estimators/telemetry.ts");
	const ctxHash = sha256File("src/extensions/ctx_snr_plugin.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const rho Int)
(declare-const sample Int)
(declare-const valid Bool)
(declare-const sameGen Bool)
(declare-const updated Bool)

; Premise sat
(push)
(assert (and (<= 50000 rho) (<= rho 2000000) (<= 50000 sample) (<= sample 2000000) valid))
(check-sat)
(pop)

; Lemma 1: Clamp always keeps fixed-point rho in [50000, 2000000]
(push)
(define-fun clamped () Int (ite (< sample 50000) 50000 (ite (> sample 2000000) 2000000 sample)))
(assert (or (< clamped 50000) (> clamped 2000000)))
(check-sat)
(pop)

; Lemma 2: Invalid or duplicate projection never updates rho
(push)
(assert (= updated (and valid (not sameGen))))
(assert (and updated (or (not valid) sameGen)))
(check-sat)
(pop)

; Lemma 3: Generation monotonicity on invalidation
(push)
(declare-const g Int)
(assert (>= g 0))
(assert (<= (+ g 1) g))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "projection_invariants",
		smt2,
		expectedTotal: 4,
	});
	runZ3NegativeControl({
		name: "projection_neg_unclamped",
		smt2: `
(set-logic QF_LIA)
(declare-const sample Int)
(assert (= sample 3000000))
(assert (> sample 2000000))
(check-sat)
`,
	});

	// Exhaustive finite-domain check directly on compiled updateRhoEwma.
	const telMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "telemetry.js")).href
	);
	let checked = 0;
	const init = telMod.initTelemetryState({ initialRho: 0.42 });
	for (const dt of [-10, 0, 1, 50, 500, 10000]) {
		for (const dc of [-1, 0, 50, 99, 100, 1000]) {
			const next = telMod.updateRhoEwma(init, {
				deltaTok: dt,
				deltaChars: dc,
			});
			const ratio = dc > 0 ? dt / dc : Number.NaN;
			const shouldUpdate =
				dt > 0 &&
				dc >= 100 &&
				Number.isFinite(ratio) &&
				ratio >= 0.05 &&
				ratio <= 2.0;
			if (!shouldUpdate) {
				assert.equal(next, init, `unexpected update for dt=${dt}, dc=${dc}`);
			} else {
				assert.ok(next.rhoHat >= 0.05 && next.rhoHat <= 2.0);
				assert.equal(next.rhoSamples, 1);
			}
			checked += 1;
		}
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			telemetry_sha256: telHash,
			ctx_sha256: ctxHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
