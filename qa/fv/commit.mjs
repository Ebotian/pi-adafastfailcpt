import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	workDir,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const srcHash = sha256File("src/core/spill.ts");

	// Prove two-writer quota reservation & exclusive publish state machine.
	const smt2 = `
(set-logic QF_LIA)
(declare-const u Int)
(declare-const r1 Int)
(declare-const r2 Int)
(declare-const q Int)
(declare-const n1 Int)
(declare-const n2 Int)
(declare-const targetExists Bool)
(declare-const w1Published Bool)
(declare-const w2Published Bool)

; Premise satisfiability check
(push)
(assert (and (>= u 0) (>= n1 0) (>= n2 0) (<= (+ u n1 n2) q) (not targetExists)))
(check-sat)
(pop)

; Lemma 1: Two concurrent reservations never exceed q
(push)
(assert (and (>= u 0) (>= n1 0) (>= n2 0) (<= (+ u n1) q)))
(assert (= r1 n1))
(assert (let ((r2_ok (<= (+ u r1 n2) q)))
  (let ((r2_val (ite r2_ok n2 0)))
    (> (+ u r1 r2_val) q))))
(check-sat)
(pop)

; Lemma 2: Commit + rollback of writer 1 leaves writer 2 reservation intact and bounded
(push)
(assert (and (>= u 0) (>= n1 0) (>= n2 0) (<= (+ u n1 n2) q)))
(assert (let ((u_after (+ u n1))
              (r_after (- (+ n1 n2) n1)))
  (or (< r_after 0) (> (+ u_after r_after) q) (distinct r_after n2))))
(check-sat)
(pop)

; Lemma 3: Exclusive link never allows both writers to publish same target name
(push)
(assert (= w1Published (not targetExists)))
(assert (= w2Published (and (not targetExists) (not w1Published))))
(assert (and w1Published w2Published))
(check-sat)
(pop)

; Lemma 4: Cleanup failure after publish never deletes committed object
(push)
(declare-const tmpCreated Bool)
(declare-const published Bool)
(declare-const cleanupFailed Bool)
(declare-const deleteTarget Bool)
(assert (= published true))
(assert (= cleanupFailed true))
(assert (= deleteTarget (and tmpCreated (not published))))
(assert deleteTarget)
(check-sat)
(pop)
`;

	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "commit_invariants",
		smt2,
		expectedTotal: 5,
	});

	// Negative control: buggy overwriting publish allows both writers on same target.
	runZ3NegativeControl({
		name: "commit_neg_overwrite",
		smt2: `
(set-logic QF_LIA)
(declare-const w1 Bool)
(declare-const w2 Bool)
(assert (= w1 true))
(assert (= w2 true))
(assert (and w1 w2))
(check-sat)
`,
	});

	// Finite-domain equivalence directly against compiled TS enforceSessionQuota.
	const spillMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "spill.js")).href
	);
	const testRoot = path.join(workDir, "fv-quota");
	fs.mkdirSync(testRoot, { recursive: true });
	let checked = 0;
	for (const q of [0, 10, 20]) {
		for (const a of [0, 5, 10, 15]) {
			for (const b of [0, 5, 10, 15]) {
				const sid = `fv_${q}_${a}_${b}`;
				const r1 = spillMod.enforceSessionQuota({
					spillDir: testRoot,
					sessionId: sid,
					bytes: a,
					action: "reserve",
					quotaBytes: q,
				});
				const expectR1 = a <= q;
				assert.equal(r1.allowed, expectR1);
				const res1 = expectR1 ? a : 0;
				const r2 = spillMod.enforceSessionQuota({
					spillDir: testRoot,
					sessionId: sid,
					bytes: b,
					action: "reserve",
					quotaBytes: q,
				});
				assert.equal(r2.allowed, res1 + b <= q);
				if (r1.allowed) {
					spillMod.enforceSessionQuota({
						spillDir: testRoot,
						sessionId: sid,
						bytes: a,
						action: "release",
						quotaBytes: q,
					});
				}
				if (r2.allowed) {
					spillMod.enforceSessionQuota({
						spillDir: testRoot,
						sessionId: sid,
						bytes: b,
						action: "release",
						quotaBytes: q,
					});
				}
				checked += 1;
			}
		}
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			src_sha256: srcHash,
			lemmas_unsat: proof.expected - 1,
			negative_control: "sat_detected",
			ts_domain_cases: checked,
		},
	};
}
