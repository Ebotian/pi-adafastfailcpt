import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);
	const telMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "telemetry.js")).href
	);
	const spillDir = path.join(workDir, "epoch-spill");
	let samples = 0;

	const think = "deep reasoning step ".repeat(350);
	const makeAsst = (id, provider, blocks) => ({
		sourceEntry: { id, type: "message" },
		messages: [
			{ role: "assistant", ...(provider ? { provider } : {}), content: blocks },
		],
	});
	const entries = [
		{
			sourceEntry: { id: "u0", type: "message" },
			messages: [{ role: "user", content: [{ type: "text", text: "keep" }] }],
		},
		makeAsst("a_anth", "anthropic", [
			{ type: "thinking", thinking: think, thinkingSignature: "sig_a" },
		]),
		makeAsst("a_ds", "deepseek", [{ type: "thinking", thinking: think }]),
		makeAsst("a_unk", undefined, [{ type: "thinking", thinking: think }]),
		makeAsst("a_red", "llama.cpp", [
			{ type: "redacted_thinking", data: "enc" },
			{ type: "text", text: "visible" },
		]),
		makeAsst("a_loc", "llama.cpp", [
			{ type: "thinking", thinking: think },
			{
				type: "toolCall",
				id: "tc1",
				name: "bash",
				arguments: { command: "id" },
			},
		]),
		{
			sourceEntry: { id: "tr1", type: "message" },
			messages: [
				{
					role: "toolResult",
					toolCallId: "tc1",
					toolName: "bash",
					content: [{ type: "text", text: "x".repeat(12000) }],
				},
			],
		},
		...Array.from({ length: 6 }, (_, i) =>
			makeAsst(`pad_${i}`, "llama.cpp", [{ type: "text", text: "ok" }]),
		),
	];

	// 1. Switched to permissive local model: anthropic/deepseek/unknown/redacted MUST remain untouched.
	const localModel = {
		provider: "llama.cpp",
		id: "local",
		contextWindow: 16384,
	};
	const plan = epochMod.planTurnBoundary({
		entries,
		message: { role: "assistant", content: [] },
		epoch: 0,
		currentTok: 15000,
		model: localModel,
		willContinue: true,
		spillDir,
		sessionId: "s_ep",
	});
	const cp = plan.compactionPlan;
	assert.equal(cp.triggered, true);
	assert.ok(!cp.strippedThinkIds.includes("a_anth"));
	assert.ok(!cp.strippedThinkIds.includes("a_ds"));
	assert.ok(!cp.strippedThinkIds.includes("a_unk"));
	assert.ok(!cp.strippedThinkIds.includes("a_red"));
	assert.ok(cp.strippedThinkIds.includes("a_loc"));
	const locEdit = cp.edits.find((e) => e.targetId === "a_loc");
	assert.ok(locEdit.replacement.content.some((b) => b.type === "toolCall"));
	assert.ok(!cp.edits.some((e) => e.targetId === "u0"));
	samples += 1;

	// 2. Switched back to anthropic: zero thinking stripped.
	const anthModel = {
		provider: "anthropic",
		id: "claude",
		contextWindow: 16384,
		compat: { requiresThinkingSignatures: true },
	};
	const anthPlan = epochMod.planTurnBoundary({
		entries,
		message: { role: "assistant", content: [] },
		epoch: 0,
		currentTok: 15000,
		model: anthModel,
		willContinue: true,
		spillDir,
		sessionId: "s_ep2",
	});
	assert.deepEqual(anthPlan.compactionPlan.strippedThinkIds, []);
	samples += 1;

	// 3. Thinking-only message keeps placeholder text when force-pruned.
	const forcePlan = epochMod.planTurnBoundary({
		entries,
		message: { role: "assistant", content: [] },
		epoch: 0,
		currentTok: 15000,
		model: localModel,
		forcePruneThinking: true,
		willContinue: true,
		spillDir,
		sessionId: "s_ep3",
	});
	const unkEdit = forcePlan.compactionPlan.edits.find(
		(e) => e.targetId === "a_unk",
	);
	if (unkEdit) {
		assert.ok(unkEdit.replacement.content.length >= 1);
	}
	samples += 1;

	// 4. Insufficient net reclaim rolls back all created spill files (0 leaks).
	const rbDir = path.join(workDir, "epoch-rollback");
	const smallBand = telMod.computeDynamicBand(
		telMod.initTelemetryState(),
		{ provider: "llama.cpp", id: "local", contextWindow: 4096 },
		0.5,
	);
	const rbRes = epochMod.selectEpochActions({
		entries: [
			{
				sourceEntry: { id: "s0", type: "message" },
				messages: [
					{
						role: "toolResult",
						toolCallId: "s0",
						toolName: "read",
						content: [{ type: "text", text: "y".repeat(1600) }],
					},
				],
			},
			...Array.from({ length: 6 }, (_, i) =>
				makeAsst(`rpad_${i}`, "llama.cpp", [{ type: "text", text: "ok" }]),
			),
		],
		epoch: 0,
		band: smallBand,
		reportedCtxTok: 3900,
		spillDir: rbDir,
		displayDir: "/very/long/display/path/".repeat(6),
	});
	assert.equal(rbRes.triggered, false);
	assert.equal(rbRes.edits.length, 0);
	assert.equal(fs.existsSync(rbDir) ? fs.readdirSync(rbDir).length : 0, 0);
	samples += 1;

	// 5. Early stop: extra eligible old tool results stay uncompacted once targetLowTok is met.
	const manyTools = [
		...Array.from({ length: 20 }, (_, i) => ({
			sourceEntry: { id: `m_${i}`, type: "message" },
			messages: [
				{
					role: "toolResult",
					toolCallId: `mc_${i}`,
					toolName: "read",
					content: [{ type: "text", text: "z".repeat(6000) }],
				},
			],
		})),
		...Array.from({ length: 6 }, (_, i) =>
			makeAsst(`mpad_${i}`, "llama.cpp", [{ type: "text", text: "ok" }]),
		),
	];
	const earlyPlan = epochMod.planTurnBoundary({
		entries: manyTools,
		message: { role: "assistant", content: [] },
		epoch: 0,
		currentTok: 30000,
		model: { provider: "llama.cpp", id: "local", contextWindow: 32768 },
		willContinue: true,
		spillDir,
		sessionId: "s_early",
	});
	assert.equal(earlyPlan.compactionPlan.triggered, true);
	assert.ok(earlyPlan.compactionPlan.evictedToolIds.length < 20);
	samples += 1;

	return {
		samples,
		metrics: {
			protected_restricted_provenance: true,
			unknown_provenance_kept: true,
			rollback_leaks: 0,
			early_stop_evicted: earlyPlan.compactionPlan.evictedToolIds.length,
		},
	};
}
