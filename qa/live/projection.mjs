import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

function createPiMock() {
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
	return { api, emit, handlers };
}

export async function run({ root, workDir }) {
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	let samples = 0;

	// 1. Real Pi 1.11.0 SessionManager compaction projection: old 10k msg dropped after compaction.
	const s = SessionManager.inMemory();
	s.appendMessage({ role: "user", content: "Z".repeat(10000), timestamp: 1 });
	const keptId = s.appendMessage({ role: "user", content: "ok", timestamp: 2 });
	s.appendCompaction("summary", keptId, 3000);
	const est = ctxMod.reconstructBranchTokens(s.getBranch(), 0.42);
	assert.ok(est < 50, `compacted branch should be small, got ${est}`);
	samples += 1;

	// 2. session_compact and session_tree events must be subscribed and invalidate projection.
	const mock = createPiMock();
	const modelA = { provider: "p1", id: "m1", contextWindow: 131_072 };
	const modelB = { provider: "p2", id: "m2", contextWindow: 131_072 };
	const state = ctxMod.ctxSnrPlugin(mock.api, {
		spillDir: workDir,
		model: modelA,
	});
	assert.ok(mock.handlers.has("session_compact"));
	assert.ok(mock.handlers.has("session_tree"));
	mock.emit("session_start", {}, { model: modelA, sessionManager: s });
	assert.ok(state.lastPromptTok < 50);
	samples += 1;

	// 3. Pure image tool_result adds IMAGE_BLOCK_EST_TOK to turnAddedTok.
	const img = { type: "image", mimeType: "image/png", data: "" };
	mock.emit("turn_start", { turnIndex: 1 }, { model: modelA });
	mock.emit(
		"tool_result",
		{ toolName: "read", toolCallId: "img1", content: [img] },
		{ model: modelA },
	);
	assert.ok(
		state.turnAddedTok >= 1000,
		`image-only tool_result must increase turnAddedTok, got ${state.turnAddedTok}`,
	);
	samples += 1;

	// 4. Causal rho learning + duplicate projection dedup + model isolation + abort/error isolation.
	mock.emit("turn_start", { turnIndex: 2 }, { model: modelA });
	const longText = "a".repeat(1000);
	const makeEnd = (prompt, out, outcome = "stop") => ({
		outcome,
		message: {
			role: "assistant",
			stopReason: "toolUse",
			usage: { input: prompt, output: out },
		},
		toolResults: [{ content: [{ type: "text", text: longText }] }],
		entries: [],
		continue: true,
		context: {
			contextEntries: [
				{
					sourceEntry: { id: "e1", type: "message" },
					messages: [{ role: "user", content: "hi" }],
				},
			],
		},
	});
	// Turn 2 establishes baseline (valid clean continuation).
	mock.emit("turn_end", makeEnd(2000, 100), { model: modelA });
	assert.equal(state.telemetryBaselineValid, true);
	// Turn 3 learns 1 valid sample (deltaTok = 500 over 1000 chars => rho = 0.5).
	mock.emit("turn_end", makeEnd(2600, 100), { model: modelA });
	const rhoAfterA = state.telemetryState?.rhoHat;
	const samplesAfterA = state.telemetryState?.rhoSamples;
	assert.equal(samplesAfterA, 1);
	assert.equal(rhoAfterA, 0.5);
	// Duplicate identical projection must NOT learn a second time.
	mock.emit("turn_end", makeEnd(2600, 100), { model: modelA });
	assert.equal(state.telemetryState?.rhoSamples, samplesAfterA);
	// Switching to modelB isolates telemetryState.
	mock.emit("model_select", { model: modelB }, { model: modelB });
	assert.equal(state.telemetryState, undefined);
	assert.equal(state.telemetryBaselineValid, false);
	// Switching back restores modelA telemetry.
	mock.emit("model_select", { model: modelA }, { model: modelA });
	assert.equal(state.telemetryState?.rhoHat, 0.5);
	// Abort invalidates baseline.
	mock.emit("turn_end", makeEnd(3000, 100, "aborted"), { model: modelA });
	assert.equal(state.telemetryBaselineValid, false);
	// session_compact invalidates baseline and updates lastPromptTok.
	mock.emit("session_compact", {}, { model: modelA, sessionManager: s });
	assert.equal(state.telemetryBaselineValid, false);
	assert.ok(state.lastPromptTok < 50);
	samples += 6;

	return {
		samples,
		metrics: {
			compacted_branch_tok: est,
			image_added_tok: 1200,
			rho_after_a: rhoAfterA,
			model_isolated: true,
			duplicate_skipped: true,
		},
	};
}
