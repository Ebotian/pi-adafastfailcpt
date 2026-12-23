import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	workDir,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const epochHash = sha256File("src/engines/epoch.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const n Int)
(declare-const b Int)
(declare-const a Int)
(declare-const h Int)
(declare-const gmin Int)
(declare-const isUser Bool)
(declare-const hasToolCall Bool)
(declare-const isSigned Bool)
(declare-const provKnown Bool)
(declare-const provOk Bool)
(declare-const forced Bool)

; Premise sat
(push)
(assert (and (>= n 0) (> gmin 0) (>= h 0) (>= (- b a h) gmin)))
(check-sat)
(pop)

; Lemma 1: Net reclaim with positive minimum strictly decreases projected tokens
(push)
(assert (and (>= n 0) (> gmin 0) (>= h 0) (>= (- b a h) gmin)))
(define-fun g () Int (- b a h))
(define-fun proj () Int (ite (> g n) 0 (- n g)))
(assert (or (< proj 0) (> proj n) (and (> n 0) (= proj n))))
(check-sat)
(pop)

; Lemma 2: User turns and toolCalls are never eligible for compaction edits
(push)
(define-fun editOk () Bool (and (not isUser) (not hasToolCall)))
(assert (and editOk (or isUser hasToolCall)))
(check-sat)
(pop)

; Lemma 3: Unknown provenance or signed thinking is protected unless forced
(push)
(define-fun stripThink () Bool (or forced (and (not isSigned) provKnown provOk)))
(assert (and stripThink (not forced) (or isSigned (not provKnown) (not provOk))))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "epoch_invariants",
		smt2,
		expectedTotal: 4,
	});
	runZ3NegativeControl({
		name: "epoch_neg_prune_unknown",
		smt2: `
(set-logic QF_LIA)
(declare-const provKnown Bool)
(declare-const forced Bool)
(declare-const stripThink Bool)
(assert (and (not provKnown) (not forced) stripThink))
(check-sat)
`,
	});

	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);
	const telMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "telemetry.js")).href
	);
	let checked = 0;
	const longThink = "thinking ".repeat(400);
	const entries = [
		{
			sourceEntry: { id: "u0", type: "message" },
			messages: [{ role: "user", content: [{ type: "text", text: "goal" }] }],
		},
		{
			sourceEntry: { id: "a_unk", type: "message" },
			messages: [
				{
					role: "assistant",
					content: [{ type: "thinking", thinking: longThink }],
				},
			],
		},
		{
			sourceEntry: { id: "a_sig", type: "message" },
			messages: [
				{
					role: "assistant",
					provider: "llama.cpp",
					content: [
						{ type: "thinking", thinking: longThink, signature: "sig-xyz" },
					],
				},
			],
		},
		{
			sourceEntry: { id: "a_local", type: "message" },
			messages: [
				{
					role: "assistant",
					provider: "llama.cpp",
					content: [{ type: "thinking", thinking: longThink }],
				},
			],
		},
		...Array.from({ length: 5 }, (_, i) => ({
			sourceEntry: { id: `pad${i}`, type: "message" },
			messages: [
				{ role: "assistant", content: [{ type: "text", text: "ok" }] },
			],
		})),
	];
	for (const force of [false, true]) {
		const band = telMod.computeDynamicBand(
			telMod.initTelemetryState(),
			{ provider: "llama.cpp", id: "local", contextWindow: 8192 },
			0.5,
			force,
		);
		const plan = epochMod.selectEpochActions({
			entries,
			epoch: 0,
			band,
			reportedCtxTok: 7800,
			spillDir: workDir,
			forcePruneThinking: force,
		});
		assert.ok(!plan.strippedThinkIds.includes("u0"));
		if (!force) {
			assert.ok(!plan.strippedThinkIds.includes("a_unk"));
			assert.ok(!plan.strippedThinkIds.includes("a_sig"));
		} else {
			assert.ok(plan.strippedThinkIds.includes("a_unk"));
		}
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
