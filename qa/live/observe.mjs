import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);

	let samples = 0;

	// 1. Default config keeps assistMode=legacy, experimentalFoldTruncatedThinking=false, streamObserve=false.
	const defCfg = cfgMod.resolveRuntimeConfig({});
	assert.equal(defCfg.assistMode, "legacy");
	assert.equal(defCfg.experimentalFoldTruncatedThinking, false);
	assert.equal(defCfg.streamObserve, false);
	samples += 1;

	// 2. Streaming observation tracks deltas, repetition window, multi-byte UTF-8, missing deltas, abort; zero persisted text.
	const handlers = new Map();
	const appended = [];
	const api = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (t, d) => appended.push({ t, d }),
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
		streamObserve: true,
	});
	emit("session_start", {}, { model });
	emit("turn_start", { turnIndex: 1 }, { model });

	// Legitimate repetition (table/hex/CJK/emoji) + multi-byte chunks: must observe without aborting.
	const chunks = [
		"DO_NOT_PERSIST_HEX_0xdeadbeef ",
		"0xdeadbeef 0xdeadbeef 0xdeadbeef ",
		"表格数据测试🚀🔥",
		"// comment line\n",
	];
	for (const ch of chunks) {
		const res = emit(
			"message_update",
			{ assistantMessageEvent: { type: "toolcall_delta", delta: ch } },
			{ model },
		);
		assert.equal(res, undefined, "stream observation must never abort");
	}
	// Missing/empty delta ignored safely.
	emit(
		"message_update",
		{ assistantMessageEvent: { type: "ping" } },
		{ model },
	);

	const turn1Res = emit(
		"turn_end",
		{
			outcome: "completed",
			messageEntryId: "obs_1",
			toolResultEntryIds: [],
			message: { role: "assistant", stopReason: "stop", content: [] },
			toolResults: [],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		},
		{ model },
	);
	assert.equal(turn1Res, undefined);
	assert.equal(state.lastTurnStreamObs?.deltaCount, 4);
	assert.equal(
		state.lastTurnStreamObs?.totalDeltaBytes,
		chunks.reduce((s, c) => s + Buffer.byteLength(c, "utf8"), 0),
	);
	assert.ok((state.lastTurnStreamObs?.maxRepetitionWindow ?? 0) > 0);
	assert.equal(
		JSON.stringify(appended).includes("DO_NOT_PERSIST_HEX"),
		false,
		"raw streaming text must never be persisted",
	);
	samples += 2;

	// 3. Aborted stream clears buffer and emits 0 entries.
	emit("turn_start", { turnIndex: 2 }, { model });
	emit(
		"message_update",
		{
			assistantMessageEvent: { type: "text_delta", delta: "RAW_ABORT_SECRET" },
		},
		{ model },
	);
	const abortOut = emit(
		"turn_end",
		{
			outcome: "aborted",
			messageEntryId: "obs_2",
			toolResultEntryIds: [],
			message: { role: "assistant", stopReason: "aborted", content: [] },
			toolResults: [],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		},
		{ model },
	);
	assert.equal(abortOut, undefined);
	assert.equal(JSON.stringify(appended).includes("RAW_ABORT_SECRET"), false);
	samples += 1;

	return {
		samples,
		metrics: {
			defaults_preserved: true,
			deltas_observed: state.lastTurnStreamObs?.deltaCount ?? 0,
			raw_persisted: false,
			auto_abort_without_capability: 0,
		},
	};
}
