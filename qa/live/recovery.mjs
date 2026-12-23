import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
	return { api, emit };
}

export async function run({ root, workDir }) {
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	let samples = 0;

	const mock = createPiMock();
	const model = { provider: "local", id: "m", contextWindow: 131_072 };
	const state = ctxMod.ctxSnrPlugin(mock.api, {
		spillDir: workDir,
		model,
		hardCaps: { sessionDeadlineSec: 100 },
	});
	mock.emit("session_start", {}, { model });

	const truncEnd = (entries = [], cont = false) => ({
		outcome: "stop",
		message: {
			role: "assistant",
			stopReason: "length",
			content: [{ type: "text", text: "cut" }],
		},
		toolResults: [],
		entries,
		continue: cont,
		context: { contextEntries: [] },
	});

	// 1. First truncation triggers 1 recovery.
	const r1 = mock.emit("turn_end", truncEnd(), { model });
	assert.equal(r1.continue, true);
	assert.equal(state.nlState.incidentRecoveries, 1);
	// 2. Consecutive truncation does NOT trigger a second recovery in same incident.
	const r2 = mock.emit("turn_end", truncEnd(), { model });
	assert.equal(r2, undefined);
	// 3. Steer continues the same incident (does NOT reset count).
	mock.emit("input", { streamingBehavior: "steer" }, { model });
	assert.equal(state.nlState.incidentRecoveries, 1);
	// 4. Fresh top-level user request resets incidentRecoveries for new incident.
	mock.emit("input", {}, { model });
	assert.equal(state.nlState.incidentRecoveries, 0);
	const r3 = mock.emit("turn_end", truncEnd(), { model });
	assert.equal(r3.continue, true);
	assert.equal(state.nlState.incidentRecoveries, 1);
	// 5. followUp resets ONLY when dequeued at turn_start.
	mock.emit("input", { streamingBehavior: "followUp" }, { model });
	assert.equal(state.nlState.incidentRecoveries, 1);
	mock.emit("turn_start", { turnIndex: 3 }, { model });
	assert.equal(state.nlState.incidentRecoveries, 0);
	samples += 5;

	// 6. HARD_STOP preserves other extensions' entries and continue: true.
	state.nlState = { phase: "HARD_STOP", incidentRecoveries: 0 };
	const priorDraft = {
		type: "custom_message",
		customType: "other-ext",
		content: "keep-me",
		display: false,
	};
	const hardRes = mock.emit("turn_end", truncEnd([priorDraft], true), {
		model,
	});
	// Returning undefined leaves runner's event.entries & event.continue intact.
	assert.equal(hardRes, undefined);
	samples += 1;

	return {
		samples,
		metrics: {
			steer_kept_count: true,
			user_input_reset: true,
			followup_deferred_reset: true,
			hard_stop_non_destructive: true,
		},
	};
}
