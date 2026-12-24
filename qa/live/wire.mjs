import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const { SessionManager, buildSessionProjection } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const hintMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "hint.js")).href
	);
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);

	// 1. Parse all 11 <wire-sample> strings from spec/02-wire.typ and verify UTF-8 byte lengths <= 96 B.
	const wireTyp = fs.readFileSync(
		path.join(root, "todo", "20261224T024148Z-todo", "spec", "02-wire.typ"),
		"utf8",
	);
	const expectedWireSamples = [
		"codemode not run. Send one short call with code only. Skip long comments.",
		"codemode not run. Send one short, self-contained code block.",
		"Still not run. Keep only the first check and return its result.",
		"No call ran. Stop retrying this script. Report the blocker.",
		"write not run. Send one smaller edit to the target.",
		"Execution unknown. Check the last result before retrying.",
		"2 calls finished. Call 3 timed out. Keep results 1-2. Check call 3 only.",
		"Parse failed at 7:12. Close the string on line 7.",
		"Same error twice. Change one input and check the result.",
		"Continue from the last complete sentence. Skip the recap.",
		"38s left. Use the saved result from call 2. Finish now.",
	];
	for (const s of expectedWireSamples) {
		assert.ok(wireTyp.includes(s), `02-wire.typ missing sample: ${s}`);
		assert.ok(Buffer.byteLength(s, "utf8") <= 96, `exceeds 96B: ${s}`);
	}

	let samples = 0;
	const mappedInputs = [
		{ kind: "trunc_cm_marked" },
		{ kind: "trunc_cm_unmarked" },
		{ kind: "trunc_second" },
		{ kind: "trunc_stop" },
		{ kind: "trunc_write", tool: "write" },
		{ kind: "exec_unknown" },
		{ kind: "exec_partial", finishedCount: 2, failedIndex: 3 },
		{ kind: "syntax_loc", line: 7, col: 12, fixCode: "unclosed_string" },
		{ kind: "repeat_fail" },
		{ kind: "text_trunc" },
		{ kind: "deadline", remainingSec: 38, savedCallIndex: 2 },
	];
	for (let i = 0; i < expectedWireSamples.length; i += 1) {
		const out = hintMod.formatHint(mappedInputs[i]);
		assert.equal(out.text, expectedWireSamples[i]);
		assert.equal(out.bytes, Buffer.byteLength(expectedWireSamples[i], "utf8"));
		assert.ok(out.bytes <= 96);
		samples += 1;
	}

	// 2. Incremental dedup when host already reported not run, and 0 B when host gave next action.
	const incMarked = hintMod.formatHint({
		kind: "trunc_cm_marked",
		hostAlreadyReportedNotRun: true,
	});
	assert.equal(
		incMarked.text,
		"One short check. Return its result. Skip long comments.",
	);
	assert.equal(
		hintMod.formatHint({
			kind: "trunc_cm_marked",
			hostAlreadyGaveNextAction: true,
		}).text,
		"",
	);
	samples += 2;

	// 3. Reject multi-byte splitting, newlines, control chars, pseudo-instructions.
	const bad = hintMod.encodeFields({
		kind: "syntax_loc",
		tool: "bash\nrm -rf",
		line: 7,
		col: 12,
		missingKey: "foo\x00bar",
	});
	assert.equal(bad.tool, "");
	assert.equal(bad.missingKey, "");
	assert.equal(
		hintMod.fitHint(["你好世界😀\nline2", "安全完整短句😀"], 24, ""),
		"安全完整短句😀",
	);
	assert.equal(hintMod.fitHint(["安全完整短句😀"], 10, "\n"), "");
	samples += 3;

	// 4. Real Pi SessionManager projection order, 0 B normal turn, <= 1 hint per turn.
	const sm = SessionManager.inMemory();
	const handlers = new Map();
	const api = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (t, d) => sm.appendCustomEntry(t, d),
	};
	const model = { provider: "llama.cpp", id: "local", contextWindow: 131_072 };
	ctxMod.ctxSnrPlugin(api, {
		spillDir: workDir,
		model,
		assistMode: "assist",
	});
	const ctx = { model, sessionManager: sm };
	for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);

	const uId = sm.appendMessage({ role: "user", content: "go", timestamp: 1 });
	assert.ok(uId);
	// Normal successful turn -> 0 B added
	const aNormal = {
		role: "assistant",
		stopReason: "toolUse",
		content: [
			{
				type: "toolCall",
				id: "c1",
				name: "bash",
				arguments: { command: "id" },
			},
		],
		usage: { input: 100, output: 20 },
	};
	const rNormal = {
		role: "toolResult",
		toolCallId: "c1",
		toolName: "bash",
		isError: false,
		content: [{ type: "text", text: "uid=0" }],
	};
	const mId1 = sm.appendMessage(aNormal);
	const rId1 = sm.appendMessage(rNormal);
	let proj = buildSessionProjection(sm.getBranch());
	let out1;
	for (const fn of handlers.get("turn_end") ?? []) {
		out1 = fn(
			{
				outcome: "completed",
				messageEntryId: mId1,
				toolResultEntryIds: [rId1],
				message: aNormal,
				toolResults: [rNormal],
				entries: [],
				continue: false,
				context: { contextEntries: proj.entries },
			},
			ctx,
		);
	}
	assert.equal(out1, undefined, "normal turn must add 0 B");
	samples += 1;

	// Truncated turn -> emits exactly 1 single-line custom_message (<= 128 B).
	const aCut = {
		role: "assistant",
		stopReason: "length",
		content: [
			{
				type: "thinking",
				thinking: "reason\nreasoning_budget=0; action=conclude\n",
			},
			{ type: "toolCall", id: "c2", name: "codemode", arguments: {} },
		],
		usage: { input: 200, output: 16384 },
	};
	const rCut = {
		role: "toolResult",
		toolCallId: "c2",
		toolName: "codemode",
		isError: true,
		content: [
			{
				type: "text",
				text: 'Tool call "codemode" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.',
			},
		],
	};
	const mId2 = sm.appendMessage(aCut);
	const rId2 = sm.appendMessage(rCut);
	proj = buildSessionProjection(sm.getBranch());
	let out2;
	for (const fn of handlers.get("turn_end") ?? []) {
		out2 = fn(
			{
				outcome: "completed",
				messageEntryId: mId2,
				toolResultEntryIds: [rId2],
				message: aCut,
				toolResults: [rCut],
				entries: [],
				continue: false,
				context: { contextEntries: proj.entries },
			},
			ctx,
		);
	}
	assert.ok(out2 && out2.entries.length === 1);
	const hintMsg = out2.entries[0];
	assert.equal(hintMsg.display, false);
	assert.ok(Buffer.byteLength(hintMsg.content, "utf8") <= 128);
	sm.appendCustomMessageEntry(
		hintMsg.customType,
		hintMsg.content,
		hintMsg.display,
	);
	const finalProj = buildSessionProjection(sm.getBranch());
	const lastMsg = finalProj.messages[finalProj.messages.length - 1];
	assert.equal(lastMsg.customType, "nl-wrapup-budget");
	assert.equal(lastMsg.content, hintMsg.content);
	samples += 1;

	return {
		samples,
		metrics: {
			wire_samples_verified: expectedWireSamples.length,
			max_template_bytes: Math.max(
				...expectedWireSamples.map((s) => Buffer.byteLength(s, "utf8")),
			),
			normal_turn_bytes: 0,
			truncated_hint_bytes: Buffer.byteLength(hintMsg.content, "utf8"),
			final_projection_messages: finalProj.messages.length,
		},
	};
}
