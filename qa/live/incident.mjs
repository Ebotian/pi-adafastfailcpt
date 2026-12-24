import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	const legacyRecFv = await import(
		pathToFileURL(path.join(root, "qa", "fv", "recovery.mjs")).href
	);
	const legacyRecLive = await import(
		pathToFileURL(path.join(root, "qa", "live", "recovery.mjs")).href
	);
	const fvRun = await import(
		pathToFileURL(path.join(root, "qa", "fv", "run.mjs")).href
	);

	let samples = 0;

	// 1. Legacy recovery invariants MUST pass untouched (tests/nl_wrapup_plugin.test.ts + fv/recovery + live/recovery).
	const testRes = spawnSync("bun", ["test", "tests/nl_wrapup_plugin.test.ts"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(
		testRes.status,
		0,
		`legacy nl_wrapup_plugin.test.ts failed:\n${testRes.stdout}\n${testRes.stderr}`,
	);
	await legacyRecFv.run({
		root,
		runZ3ExpectFirstSatRestUnsat: fvRun.runZ3ExpectFirstSatRestUnsat,
		runZ3NegativeControl: fvRun.runZ3NegativeControl,
		sha256File: fvRun.sha256File,
	});
	await legacyRecLive.run({ root, workDir });
	samples += 3;

	// 2. Assist-mode multi-turn truncation routing + missing required arg + text-only + steer/followUp/user boundaries.
	const handlers = new Map();
	const api = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: () => {},
	};
	const emit = (ev, payload = {}, ctx = {}) => {
		let last;
		for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
		return last;
	};
	const model = { provider: "llama.cpp", id: "local", contextWindow: 131_072 };
	const state = ctxMod.ctxSnrPlugin(api, {
		spillDir: workDir,
		model,
		assistMode: "assist",
	});
	emit("session_start", {}, { model });

	const makeCutEnd = (id, withToolResult) => ({
		outcome: "completed",
		messageEntryId: id,
		toolResultEntryIds: withToolResult ? [`r_${id}`] : [],
		message: {
			role: "assistant",
			stopReason: "length",
			content: [
				{
					type: "thinking",
					thinking: "x\nreasoning_budget=0; action=conclude\n",
				},
				{ type: "toolCall", id: `tc_${id}`, name: "codemode", arguments: {} },
			],
		},
		toolResults: withToolResult
			? [
					{
						toolCallId: `tc_${id}`,
						toolName: "codemode",
						isError: true,
						content: [
							{
								type: "text",
								text: 'Tool call "codemode" was not executed: the response hit the output token limit, so its arguments may be truncated.',
							},
						],
					},
				]
			: [],
		entries: [],
		continue: false,
		context: { contextEntries: [] },
	});

	// Consecutive truncations with natural Pi toolResults (continueExtra stays false because Pi already continues!).
	const d1 = emit("turn_end", makeCutEnd("m1", true), { model });
	assert.ok(d1.entries[0].content.includes("Skip long comments"));
	assert.equal(
		d1.continue,
		false,
		"natural toolResults continuation preserved",
	);
	const d2 = emit("turn_end", makeCutEnd("m2", true), { model });
	assert.ok(d2.entries[0].content.includes("Keep only the first check"));
	const d3 = emit("turn_end", makeCutEnd("m3", true), { model });
	assert.ok(d3.entries[0].content.includes("Stop retrying"));
	const d4 = emit("turn_end", makeCutEnd("m4", true), { model });
	assert.equal(d4, undefined, "4th truncation silent");
	samples += 4;

	// Fresh user input resets incident; text-only truncation triggers 1 extra continue max.
	emit("input", {}, { model });
	assert.equal(state.nlState.incident?.truncStreak, 0);
	const makeTextCut = (id) => ({
		outcome: "completed",
		messageEntryId: id,
		toolResultEntryIds: [],
		message: {
			role: "assistant",
			stopReason: "length",
			content: [{ type: "text", text: "partial answer" }],
		},
		toolResults: [],
		entries: [],
		continue: false,
		context: { contextEntries: [] },
	});
	const t1 = emit("turn_end", makeTextCut("mt1"), { model });
	assert.equal(t1.continue, true);
	assert.ok(
		t1.entries[0].content.includes("Continue from the last complete sentence"),
	);
	// Steer keeps extraContinueUsed = true.
	emit("input", { streamingBehavior: "steer" }, { model });
	const t2 = emit("turn_end", makeTextCut("mt2"), { model });
	assert.equal(
		t2.continue,
		false,
		"same incident allows at most 1 extra continue",
	);
	// followUp defers reset until turn_start.
	emit("input", { streamingBehavior: "followUp" }, { model });
	assert.equal(state.nlState.incident?.extraContinueUsed, true);
	emit("turn_start", { turnIndex: 10 }, { model });
	assert.equal(state.nlState.incident?.extraContinueUsed, false);
	samples += 3;

	// Missing required arg on non-length turn.
	const mArg = emit(
		"turn_end",
		{
			outcome: "completed",
			messageEntryId: "ma1",
			toolResultEntryIds: ["ra1"],
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", id: "ca1", name: "bash", arguments: {} }],
			},
			toolResults: [
				{
					toolCallId: "ca1",
					toolName: "bash",
					isError: true,
					content: [{ type: "text", text: "missing command" }],
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		},
		{ model },
	);
	assert.ok(mArg.entries[0].content.includes("missing required command"));
	samples += 1;

	return {
		samples,
		metrics: {
			legacy_contracts_passed: true,
			saturation_verified: true,
			single_extra_continue_verified: true,
			missing_arg_routed: true,
		},
	};
}
