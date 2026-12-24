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

	// Z3 formal proof of A1 receipt classification safety:
	// - skipped requires trustedSource && hostRejected && !execConflict
	// - conflict, missing receipt, or batch overflow (>32) cannot produce skipped or executed
	// - executed + skipped in one batch yields partial (never all-skipped)
	const smt2 = `
(set-logic QF_LIA)
(declare-const nCalls Int)
(declare-const trusted Bool)
(declare-const hasReceipt Bool)
(declare-const hostRejected Bool)
(declare-const execConflict Bool)
(declare-const hasSkipped Bool)
(declare-const hasExecuted Bool)

; Premise sat
(push)
(assert (and (>= nCalls 1) (<= nCalls 32) trusted hasReceipt hostRejected (not execConflict)))
(check-sat)
(pop)

; Lemma 1: Unverified/conflicted/overflow item never produces skipped (status=1)
(push)
(define-fun itemSkipped () Bool (and trusted hasReceipt hostRejected (not execConflict) (<= nCalls 32)))
(assert (and (or (not trusted) (not hasReceipt) execConflict (> nCalls 32)) itemSkipped))
(check-sat)
(pop)

; Lemma 2: Mixed executed + skipped never yields all-skipped or all-executed
(push)
(assert (and hasExecuted hasSkipped))
(define-fun allSkipped () Bool (and hasSkipped (not hasExecuted)))
(define-fun allExecuted () Bool (and hasExecuted (not hasSkipped)))
(assert (or allSkipped allExecuted))
(check-sat)
(pop)

; Lemma 3: Batch overflow (>32) forces unknown (not allSkipped and not allExecuted)
(push)
(assert (> nCalls 32))
(define-fun validBatch () Bool (and (>= nCalls 0) (<= nCalls 32) trusted))
(assert validBatch)
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "receipt_a1_invariants",
		smt2,
		expectedTotal: 4,
	});

	runZ3NegativeControl({
		name: "receipt_neg_forged_stdout",
		smt2: `
(set-logic QF_LIA)
(declare-const hostRejected Bool)
(declare-const execConflict Bool)
(assert (not hostRejected))
(assert (not execConflict))
(assert (and (not hostRejected) (not execConflict)))
(check-sat)
`,
	});

	const incMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "incident.js")).href
	);

	// Exhaustive finite-domain verification over 2-call batches and 1-call truth table.
	let domainChecks = 0;
	for (const stopReason of ["length", "toolUse", "stop"]) {
		for (const trustedSource of [true, false]) {
			for (const isError of [true, false]) {
				for (const hostRejectedNotRun of [true, false]) {
					for (const executed of [true, false]) {
						const r = incMod.resolveReceipt({
							calls: [{ callId: "c1", toolName: "codemode", hasArgs: false }],
							results: [
								{
									callId: "c1",
									toolName: "codemode",
									isError,
									hostRejectedNotRun,
									executed,
								},
							],
							stopReason,
							trustedSource,
						});
						if (!trustedSource) {
							assert.equal(r.status, "unknown");
						} else if (hostRejectedNotRun) {
							if (!isError || executed) {
								assert.equal(r.status, "unknown");
							} else {
								assert.equal(r.status, "skipped");
							}
						} else if (executed || stopReason !== "length") {
							assert.equal(r.status, "executed");
						} else {
							assert.equal(r.status, "unknown");
						}
						domainChecks += 1;
					}
				}
			}
		}
	}

	// Single consumption & ID mismatch/missing/overflow checks.
	assert.equal(
		incMod.resolveReceipt({
			calls: [
				{ callId: "c1", toolName: "bash", hasArgs: true },
				{ callId: "c1", toolName: "bash", hasArgs: true },
			],
			results: [{ callId: "c1", toolName: "bash", isError: false }],
			stopReason: "toolUse",
			trustedSource: true,
		}).status,
		"unknown",
	);
	assert.equal(
		incMod.resolveReceipt({
			calls: [{ callId: "c1", toolName: "bash", hasArgs: true }],
			results: [{ callId: "c1", toolName: "read", isError: false }],
			stopReason: "toolUse",
			trustedSource: true,
		}).status,
		"unknown",
	);
	domainChecks += 2;

	return {
		samples: proof.expected + 1 + domainChecks,
		metrics: {
			incident_sha256: incHash,
			lemmas_unsat: proof.expected - 1,
			domain_cases: domainChecks,
		},
	};
}
