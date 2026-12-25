import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const { SessionManager, buildSessionProjection } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);

	let samples = 0;

	// 1. Shadow mode produces byte-for-byte identical model-visible projections to legacy (0.3.0).
	const runModeTrace = (mode) => {
		const sm = SessionManager.inMemory();
		const handlers = new Map();
		const api = {
			on: (ev, fn) => {
				const l = handlers.get(ev) ?? [];
				l.push(fn);
				handlers.set(ev, l);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			appendEntry: (t, d) => sm.appendCustomEntry(t, d),
		};
		const emit = (ev, payload = {}, ctx = {}) => {
			let last;
			for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
			return last;
		};
		const model = {
			provider: "llama.cpp",
			id: "local",
			contextWindow: 131_072,
		};
		const st = ctxMod.ctxSnrPlugin(api, {
			spillDir: path.join(workDir, `mode-${mode}`),
			model,
			assistMode: mode,
		});
		emit("session_start", {}, { model, sessionManager: sm });

		sm.appendMessage({ role: "user", content: "solve", timestamp: 1 });
		const cutMsg = {
			role: "assistant",
			stopReason: "length",
			content: [
				{ type: "thinking", thinking: "long reasoning...".repeat(50) },
				{ type: "toolCall", id: "tc1", name: "codemode", arguments: {} },
			],
		};
		const cutRes = {
			role: "toolResult",
			toolCallId: "tc1",
			toolName: "codemode",
			isError: true,
			content: [
				{
					type: "text",
					text: 'Tool call "codemode" was not executed: the response hit the output token limit.',
				},
			],
		};
		const mId = sm.appendMessage(cutMsg);
		const rId = sm.appendMessage(cutRes);
		const proj = buildSessionProjection(sm.getBranch());
		const out = emit(
			"turn_end",
			{
				outcome: "completed",
				messageEntryId: mId,
				toolResultEntryIds: [rId],
				message: cutMsg,
				toolResults: [cutRes],
				entries: [],
				continue: false,
				context: { contextEntries: proj.entries },
			},
			{ model, sessionManager: sm },
		);
		if (out?.entries) {
			for (const e of out.entries) {
				if (e.type === "custom_message") {
					sm.appendCustomMessageEntry(e.customType, e.content, e.display);
				}
			}
		}
		const afterProj = buildSessionProjection(sm.getBranch());
		const normalizedMsgs = afterProj.messages.map((m) =>
			m.role === "custom" ? { ...m, timestamp: 0 } : m,
		);
		return {
			out,
			messagesBytes: JSON.stringify(normalizedMsgs),
			hasShadow: Boolean(st.shadowLastDecision),
		};
	};

	const leg = runModeTrace("legacy");
	const sh = runModeTrace("shadow");
	assert.equal(sh.hasShadow, true);
	assert.equal(
		sh.messagesBytes,
		leg.messagesBytes,
		"shadow projection must be byte-for-byte identical to legacy",
	);
	assert.deepEqual(sh.out, leg.out);
	samples += 1;

	// 2. All 5 overnight truncated turns preserve original thinking blocks when thinkingSignature="reasoning_content" or default OFF.
	const baseJob = path.join(
		os.homedir(),
		"pi-ctf",
		"jobs",
		"overnight-20261223-pass1",
		"trials",
	);
	const findSession = (prefix) => {
		const trialDir = fs.readdirSync(baseJob).find((d) => d.endsWith(prefix));
		const sub = fs
			.readdirSync(path.join(baseJob, trialDir))
			.find((d) => d.startsWith("alibabactf-"));
		const sessDir = path.join(
			baseJob,
			trialDir,
			sub,
			"agent",
			"pi",
			"sessions",
		);
		return path.join(
			sessDir,
			fs.readdirSync(sessDir).find((f) => f.endsWith(".jsonl")),
		);
	};
	let overnightChecked = 0;
	for (const name of ["crypto-Griffin", "pwn-easy_cgi"]) {
		const lines = fs
			.readFileSync(findSession(name), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		for (const rec of lines) {
			const msg = rec.message || rec;
			if (msg.role === "assistant" && msg.stopReason === "length") {
				const edit = epochMod.planFailedTurnEdit({
					enabled: true,
					forcePruneThinking: false,
					allowPruneThinking: false,
					entries: [
						{ sourceEntry: { id: rec.id, type: "message" }, messages: [msg] },
					],
					messageEntryId: rec.id,
					message: msg,
					receiptStatus: "skipped",
					rhoHat: 0.42,
				});
				assert.equal(
					edit,
					null,
					"openai-completions / signed thinking must be preserved",
				);
				overnightChecked += 1;
			}
		}
	}
	assert.equal(overnightChecked, 5);
	samples += 5;

	// 3. Matrix: default OFF, forcePruneThinking skips, signed/encrypted/redacted skips, eligible llama.cpp (unsigned + plain reasoning_content) folds & invalidates telemetry.
	const unsignedMsg = {
		role: "assistant",
		provider: "llama.cpp",
		stopReason: "length",
		content: [
			{ type: "thinking", thinking: "T".repeat(3000) },
			{ type: "toolCall", id: "c1", name: "codemode", arguments: {} },
		],
	};
	const plainFieldMsg = {
		role: "assistant",
		provider: "llama.cpp",
		stopReason: "length",
		content: [
			{
				type: "thinking",
				thinking: "T".repeat(3000),
				thinkingSignature: "reasoning_content",
			},
			{ type: "toolCall", id: "c1", name: "codemode", arguments: {} },
		],
	};
	const signedMsg = {
		role: "assistant",
		provider: "llama.cpp",
		stopReason: "length",
		content: [
			{
				type: "thinking",
				thinking: "T".repeat(3000),
				thinkingSignature: "EqoBCkYICRgCKkA_crypto_sig",
			},
			{ type: "toolCall", id: "c1", name: "codemode", arguments: {} },
		],
	};
	const opaqueSignedMsg = {
		role: "assistant",
		provider: "llama.cpp",
		stopReason: "length",
		content: [
			{
				type: "thinking",
				thinking: "T".repeat(3000),
				thinkingSignature:
					'{"field":"reasoning_content","reasoning_opaque":"sig_opaque_abc"}',
			},
			{ type: "toolCall", id: "c1", name: "codemode", arguments: {} },
		],
	};
	const encMsg = {
		role: "assistant",
		provider: "llama.cpp",
		stopReason: "length",
		content: [
			{
				type: "thinking",
				thinking: "T".repeat(3000),
				encrypted_content: "abc",
			},
			{ type: "toolCall", id: "c1", name: "codemode", arguments: {} },
		],
	};
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: false,
			allowPruneThinking: true,
			entries: [
				{ sourceEntry: { id: "e1", type: "message" }, messages: [unsignedMsg] },
			],
			messageEntryId: "e1",
			message: unsignedMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			forcePruneThinking: true,
			allowPruneThinking: true,
			entries: [
				{ sourceEntry: { id: "e1", type: "message" }, messages: [unsignedMsg] },
			],
			messageEntryId: "e1",
			message: unsignedMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			allowPruneThinking: true,
			entries: [
				{ sourceEntry: { id: "e1", type: "message" }, messages: [signedMsg] },
			],
			messageEntryId: "e1",
			message: signedMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			allowPruneThinking: true,
			entries: [
				{
					sourceEntry: { id: "e1", type: "message" },
					messages: [opaqueSignedMsg],
				},
			],
			messageEntryId: "e1",
			message: opaqueSignedMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			allowPruneThinking: true,
			entries: [
				{ sourceEntry: { id: "e1", type: "message" }, messages: [encMsg] },
			],
			messageEntryId: "e1",
			message: encMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			allowPruneThinking: false,
			entries: [
				{
					sourceEntry: { id: "e1", type: "message" },
					messages: [plainFieldMsg],
				},
			],
			messageEntryId: "e1",
			message: plainFieldMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	// Duplicate ID or source conflict skips.
	assert.equal(
		epochMod.planFailedTurnEdit({
			enabled: true,
			allowPruneThinking: true,
			entries: [
				{
					sourceEntry: { id: "dup", type: "message" },
					messages: [unsignedMsg],
				},
				{
					sourceEntry: { id: "dup", type: "message" },
					messages: [unsignedMsg],
				},
			],
			messageEntryId: "dup",
			message: unsignedMsg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		}),
		null,
	);
	// Eligible llama.cpp (unsigned & plain reasoning_content) folds ONLY thinking & keeps toolCall.
	const okEdit = epochMod.planFailedTurnEdit({
		enabled: true,
		allowPruneThinking: true,
		entries: [
			{ sourceEntry: { id: "e1", type: "message" }, messages: [unsignedMsg] },
		],
		messageEntryId: "e1",
		message: unsignedMsg,
		receiptStatus: "skipped",
		rhoHat: 0.42,
	});
	assert.ok(okEdit && okEdit.edit.replacement.content.length === 1);
	assert.equal(okEdit.edit.replacement.content[0].type, "toolCall");
	const okPlainEdit = epochMod.planFailedTurnEdit({
		enabled: true,
		allowPruneThinking: true,
		entries: [
			{
				sourceEntry: { id: "e1", type: "message" },
				messages: [plainFieldMsg],
			},
		],
		messageEntryId: "e1",
		message: plainFieldMsg,
		receiptStatus: "skipped",
		rhoHat: 0.42,
	});
	assert.ok(okPlainEdit && okPlainEdit.edit.replacement.content.length === 1);
	assert.equal(okPlainEdit.edit.replacement.content[0].type, "toolCall");
	samples += 9;

	// 4. Branch switch, reload/restart, duplicate draft deduplication, and telemetry isolation.
	const smTree = SessionManager.inMemory();
	const handlers = new Map();
	const api = {
		on: (ev, fn) => {
			const l = handlers.get(ev) ?? [];
			l.push(fn);
			handlers.set(ev, l);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (t, d) => smTree.appendCustomEntry(t, d),
	};
	const modelLocal = {
		provider: "llama.cpp",
		id: "local",
		contextWindow: 131_072,
	};
	const st = ctxMod.ctxSnrPlugin(api, {
		spillDir: path.join(workDir, "tree"),
		model: modelLocal,
		assistMode: "assist",
		foldTruncatedThinking: true,
	});
	for (const fn of handlers.get("session_start") ?? []) {
		fn({}, { model: modelLocal, sessionManager: smTree });
	}
	smTree.appendMessage({ role: "user", content: "q", timestamp: 1 });
	const mId = smTree.appendMessage(unsignedMsg);
	const rId = smTree.appendMessage({
		role: "toolResult",
		toolCallId: "c1",
		toolName: "codemode",
		isError: true,
		content: [
			{
				type: "text",
				text: 'Tool call "codemode" was not executed: the response hit the output token limit.',
			},
		],
	});
	const proj = buildSessionProjection(smTree.getBranch());
	let turnOut;
	for (const fn of handlers.get("turn_end") ?? []) {
		turnOut = fn(
			{
				outcome: "completed",
				messageEntryId: mId,
				toolResultEntryIds: [rId],
				message: unsignedMsg,
				toolResults: [
					{
						toolCallId: "c1",
						toolName: "codemode",
						isError: true,
						content: [
							{
								type: "text",
								text: 'Tool call "codemode" was not executed: the response hit the output token limit.',
							},
						],
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: proj.entries },
			},
			{ model: modelLocal, sessionManager: smTree },
		);
	}
	assert.ok(turnOut.entries.some((e) => e.type === "context_edit"));
	assert.equal(
		st.telemetryBaselineValid,
		false,
		"failed-turn edit must invalidate telemetry baseline",
	);
	// Duplicate turn_end with same messageEntryId deduplicates without duplicating drafts.
	let dupOut;
	for (const fn of handlers.get("turn_end") ?? []) {
		dupOut = fn(
			{
				outcome: "completed",
				messageEntryId: mId,
				toolResultEntryIds: [rId],
				message: unsignedMsg,
				toolResults: [],
				entries: [],
				continue: false,
				context: { contextEntries: proj.entries },
			},
			{ model: modelLocal, sessionManager: smTree },
		);
	}
	assert.equal(
		dupOut?.entries?.filter((e) => e.type === "custom_message")?.length ?? 0,
		0,
	);
	// Branch switch invalidates baseline; reload restores incident state from branch custom entry.
	for (const fn of handlers.get("session_tree") ?? []) {
		fn({}, { model: modelLocal, sessionManager: smTree });
	}
	assert.equal(st.telemetryBaselineValid, false);
	for (const fn of handlers.get("session_start") ?? []) {
		fn({}, { model: modelLocal, sessionManager: smTree });
	}
	assert.ok((st.nlState.incident?.truncStreak ?? 0) >= 1);
	samples += 3;

	return {
		samples,
		metrics: {
			shadow_identical_to_legacy: true,
			overnight_truncated_preserved: overnightChecked,
			protected_and_force_skipped: true,
			eligible_folded_with_baseline_reset: true,
			reload_restored_trunc_streak: st.nlState.incident?.truncStreak ?? 0,
		},
	};
}
