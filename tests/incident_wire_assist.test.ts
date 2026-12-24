import { describe, expect, test } from "bun:test";
import { resolveRuntimeConfig } from "../src/core/config.ts";
import {
	encodeFields,
	fitHint,
	formatHint,
	HINT_MAX_BYTES,
} from "../src/core/hint.ts";
import {
	admitToolOutput,
	assembleSpillView,
} from "../src/engines/admission.ts";
import {
	evaluateNlWrapup,
	planFailedTurnEdit,
	planTurnBoundary,
} from "../src/engines/epoch.ts";
import {
	classifyResult,
	type IncidentState,
	matchBatch,
	resolveReceipt,
	stepIncident,
} from "../src/estimators/incident.ts";
import { ctxSnrPlugin } from "../src/extensions/ctx_snr_plugin.ts";

describe("hint wire dictionary & UTF-8 budget", () => {
	test("formats all 11 wire templates within 96B and enforces L<=128 with zero control leaks", () => {
		const cases = [
			{ kind: "trunc_cm_marked" as const },
			{ kind: "trunc_cm_unmarked" as const },
			{ kind: "trunc_second" as const },
			{ kind: "trunc_stop" as const },
			{ kind: "trunc_write" as const, tool: "write" },
			{ kind: "exec_unknown" as const },
			{ kind: "exec_partial" as const, finishedCount: 2, failedIndex: 3 },
			{
				kind: "syntax_loc" as const,
				line: 7,
				col: 12,
				fixCode: "unclosed_string",
			},
			{ kind: "repeat_fail" as const },
			{ kind: "text_trunc" as const },
			{ kind: "deadline" as const, remainingSec: 38, savedCallIndex: 2 },
		];
		for (const c of cases) {
			const h = formatHint(c);
			expect(h.omitted).toBe(false);
			expect(h.bytes).toBeGreaterThan(0);
			expect(h.bytes).toBeLessThanOrEqual(96);
			expect(h.serializedBytes).toBeLessThanOrEqual(HINT_MAX_BYTES);
			expect(h.text.includes("\n")).toBe(false);
		}
		expect(fitHint(["a".repeat(200), "short ok"], 20, "\n")).toBe("short ok");
		expect(fitHint(["too long for budget"], 5, "\n")).toBe("");
		const bad = encodeFields({
			kind: "syntax_loc",
			tool: "rm -rf /\n",
			line: -1,
			col: 2.5,
			missingKey: "bad\nkey",
		});
		expect(bad.tool).toBe("");
		expect(bad.line).toBeUndefined();
		expect(bad.col).toBeUndefined();
		expect(bad.missingKey).toBe("");
	});
});

describe("incident receipt classification & state machine", () => {
	const baseState: IncidentState = {
		phase: "ACTIVE",
		truncStreak: 0,
		budgetHitStreak: 0,
		extraContinueUsed: false,
		repeatHintEmitted: false,
		duplicateFailureCount: 0,
		lastFailure: null,
		envEpoch: 0,
		seenEventIds: [],
		lastBranchId: "main",
	};

	test("A1: classifies skipped vs executed vs partial vs unknown safely", () => {
		const m = matchBatch(
			[{ callId: "c1", toolName: "codemode", hasArgs: false }],
			[
				{
					callId: "c1",
					toolName: "codemode",
					isError: true,
					hostRejectedNotRun: true,
				},
			],
			{ stopReason: "length", trustedSource: true },
		);
		expect(m.valid).toBe(true);
		const p0 = m.pairs[0];
		expect(p0).toBeDefined();
		if (p0) expect(classifyResult(p0)).toBe("skipped");

		// Conflict: hostRejectedNotRun + executed => unknown
		const conflict = resolveReceipt({
			calls: [{ callId: "c1", toolName: "codemode", hasArgs: false }],
			results: [
				{
					callId: "c1",
					toolName: "codemode",
					isError: true,
					hostRejectedNotRun: true,
					executed: true,
				},
			],
			stopReason: "length",
			trustedSource: true,
		});
		expect(conflict.status).toBe("unknown");

		// Overflow > 32 => unknown
		const manyCalls = Array.from({ length: 33 }, (_, i) => ({
			callId: `c_${i}`,
			toolName: "bash",
			hasArgs: true,
		}));
		const manyRes = manyCalls.map((c) => ({
			callId: c.callId,
			toolName: "bash",
			isError: false,
		}));
		expect(
			resolveReceipt({
				calls: manyCalls,
				results: manyRes,
				stopReason: "toolUse",
				trustedSource: true,
			}).status,
		).toBe("unknown");
	});

	test("A2/A4: saturation at 3, idempotency, repeat_fail on 3rd budget hit + dup failure", () => {
		let s = baseState;
		for (let i = 0; i < 4; i += 1) {
			const res = stepIncident({
				state: s,
				facts: {
					sessionId: "s1",
					branchId: "main",
					messageEntryId: `m_${i}`,
					outcome: "completed",
					stopReason: "length",
					trustedSource: true,
					trustedBudgetHit: true,
					willContinue: true,
					externalContinue: false,
					nowMs: 1_000 + i * 1000,
					calls: [{ callId: "c1", toolName: "codemode", hasArgs: false }],
					results: [
						{
							callId: "c1",
							toolName: "codemode",
							isError: true,
							hostRejectedNotRun: true,
							hostAlreadyReportedNotRun: true,
						},
					],
				},
			});
			if (i === 0) expect(res.hint.code).toBe("trunc_cm_marked");
			if (i === 1) expect(res.hint.code).toBe("trunc_second");
			if (i === 2) expect(res.hint.code).toBe("trunc_stop");
			if (i === 3) expect(res.hint.text).toBe("");
			expect(res.continueExtra).toBe(false);
			s = res.state;
		}
		// Duplicate delivery of m_0 must deduplicate with no transition.
		const dup = stepIncident({
			state: s,
			facts: {
				sessionId: "s1",
				branchId: "main",
				messageEntryId: "m_0",
				outcome: "completed",
				stopReason: "length",
				trustedSource: true,
				trustedBudgetHit: true,
				willContinue: true,
				externalContinue: false,
				nowMs: 5_000,
				calls: [{ callId: "c1", toolName: "codemode", hasArgs: false }],
				results: [
					{
						callId: "c1",
						toolName: "codemode",
						isError: true,
						hostRejectedNotRun: true,
					},
				],
			},
		});
		expect(dup.deduplicated).toBe(true);
		expect(dup.state).toEqual(s);
	});
});

describe("shadow/assist mode, failed turn folding, mid-log snippet & plugin hooks", () => {
	test("shadow mode preserves legacy output identically; planFailedTurnEdit skips forcePruneThinking", () => {
		const msg = {
			role: "assistant",
			stopReason: "length",
			content: [
				{ type: "thinking", thinking: "x".repeat(4000) },
				{ type: "toolCall", id: "tc1", name: "codemode", arguments: {} },
			],
		};
		const leg = evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: 0 },
			message: msg,
			nowMs: 1000,
			assistMode: "legacy",
		});
		const sh = evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: 0 },
			message: msg,
			nowMs: 1000,
			assistMode: "shadow",
		});
		expect(sh.entries).toEqual(leg.entries);
		expect(sh.continue).toBe(leg.continue);
		expect(sh.triggered).toBe(leg.triggered);

		const entries = [
			{
				sourceEntry: { id: "e_cut", type: "message", provider: "llama.cpp" },
				messages: [msg],
			},
		];
		expect(
			planFailedTurnEdit({
				enabled: true,
				forcePruneThinking: true,
				allowPruneThinking: true,
				entries,
				messageEntryId: "e_cut",
				message: msg,
				receiptStatus: "skipped",
				rhoHat: 0.42,
			}),
		).toBeNull();
		const edit = planFailedTurnEdit({
			enabled: true,
			forcePruneThinking: false,
			allowPruneThinking: true,
			entries,
			messageEntryId: "e_cut",
			message: msg,
			receiptStatus: "skipped",
			rhoHat: 0.42,
		});
		expect(edit).not.toBeNull();
		expect(edit?.reclaimedTok).toBeGreaterThan(1000);

		const plan = planTurnBoundary({
			entries,
			message: msg,
			epoch: 0,
			currentTok: 5000,
			model: { provider: "llama.cpp", id: "local", contextWindow: 131_072 },
			assistMode: "assist",
			experimentalFoldTruncatedThinking: false,
			messageEntryId: "e_cut",
		});
		expect(plan.foldedFailedTurn).toBeUndefined();
	});

	test("assembleSpillView extracts mid-log error snippet <= 384B and deduplicates overlaps", () => {
		const lines = Array.from({ length: 400 }, (_, i) =>
			i === 200
				? "LINE_200_ERROR: segmentation fault at offset 0xdeadbeef"
				: `LINE_${String(i).padStart(3, "0")}: normal diagnostic payload abcdefghijklmnop`,
		);
		const rawText = lines.join("\n");
		const errOffset =
			Buffer.byteLength(lines.slice(0, 200).join("\n"), "utf8") + 1;
		const view = assembleSpillView({
			headerLine: '{"ctx_ptr":true,"ptr":"p.txt"}',
			rawText,
			ptr: "p.txt",
			rawBytes: Buffer.byteLength(rawText, "utf8"),
			budgetBytes: 2048,
			shouldFold: false,
			errorByteRange: { start: errOffset, end: errOffset + 20 },
		});
		expect(Buffer.byteLength(view, "utf8")).toBeLessThanOrEqual(2048);
		expect(view).toContain("LINE_199:");
		expect(view).toContain("LINE_200_ERROR:");
		expect(view).toContain("LINE_201:");
		expect(view).toContain("[error_context]");

		// Overlap with head preview -> zero duplication
		const headView = admitToolOutput({
			rawText,
			turnIndex: 1,
			callId: "c_head",
			policy: resolveRuntimeConfig({ model: { contextWindow: 131_072 } }).ctx,
			occupancy: 0.2,
			skipDiskWrite: true,
			errorByteRange: { start: 10, end: 20 },
		});
		expect(headView.text.match(/LINE_000:/g)?.length ?? 0).toBe(1);
	});

	test("ctxSnrPlugin passthrough & streamObserve zero raw persistence", () => {
		type HandlerFn = Parameters<Parameters<typeof ctxSnrPlugin>[0]["on"]>[1];
		const handlers = new Map<string, HandlerFn[]>();
		const appended: Array<{ t: string; d: unknown }> = [];
		const api: Parameters<typeof ctxSnrPlugin>[0] = {
			on: (ev: string, fn: HandlerFn) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			appendEntry: (t: string, d: unknown) => appended.push({ t, d }),
		};
		const state = ctxSnrPlugin(api, {
			assistMode: "assist",
			streamObserve: true,
			model: { provider: "llama.cpp", id: "local", contextWindow: 131_072 },
		});
		const model = {
			provider: "llama.cpp",
			id: "local",
			contextWindow: 131_072,
		};
		for (const fn of handlers.get("session_start") ?? []) fn({}, { model });
		for (const fn of handlers.get("turn_start") ?? [])
			fn({ turnIndex: 1 }, { model });
		for (const fn of handlers.get("message_update") ?? []) {
			fn(
				{
					assistantMessageEvent: {
						type: "toolcall_delta",
						delta: "SECRET_RAW_DELTA_TEXT\n// comment line\n",
					},
				},
				{ model },
			);
		}
		let toolOut: unknown;
		for (const fn of handlers.get("tool_result") ?? []) {
			toolOut = fn(
				{
					toolName: "codemode",
					toolCallId: "tc1",
					content: [{ type: "text", text: "" }],
					details: {
						calls: [
							{
								readOnly: true,
								passthroughAllowed: true,
								status: "ok",
								output: "SINGLE_READONLY_VALUE_42",
							},
						],
					},
				},
				{ model },
			);
		}
		expect(
			(toolOut as { content: Array<{ text: string }> }).content[0]?.text,
		).toBe("SINGLE_READONLY_VALUE_42");
		for (const fn of handlers.get("turn_end") ?? []) {
			fn(
				{
					outcome: "completed",
					messageEntryId: "m1",
					message: { role: "assistant", stopReason: "stop", content: [] },
					toolResults: [],
					entries: [],
					continue: false,
					context: { contextEntries: [] },
				},
				{ model },
			);
		}
		expect(state.lastTurnStreamObs?.deltaCount).toBe(1);
		expect(JSON.stringify(appended)).not.toContain("SECRET_RAW_DELTA_TEXT");
	});

	test("partial execution cause disambiguation & verified saved result gating", () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const api: Parameters<typeof ctxSnrPlugin>[0] = {
			on: (ev, fn) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn as (...args: unknown[]) => unknown);
				handlers.set(ev, list);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			appendEntry: () => {},
		};
		const model = {
			provider: "llama.cpp",
			id: "local",
			contextWindow: 131_072,
		};
		const state = ctxSnrPlugin(api, {
			assistMode: "assist",
			model,
			sessionStartMs: Date.now() - 950,
			hardCaps: { sessionDeadlineSec: 10 },
		});
		const emit = (ev: string, payload: unknown) => {
			let last: unknown;
			for (const fn of handlers.get(ev) ?? []) last = fn(payload, { model });
			return last;
		};
		emit("session_start", {});

		// 1. Completed codemode (!isError) with write(ok) + bash(error) is executed, NOT partial timeout.
		const normalRes = emit("turn_end", {
			outcome: "completed",
			messageEntryId: "m_exec",
			toolResultEntryIds: ["r_exec"],
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "c1",
						name: "codemode",
						arguments: { code: "x" },
					},
				],
			},
			toolResults: [
				{
					toolCallId: "c1",
					toolName: "codemode",
					isError: false,
					content: [
						{ type: "text", text: "Script completed\nOutput:\nTraceback" },
					],
					details: {
						calls: [
							{ id: "c1/1", name: "write", status: "ok", durationMs: 40 },
							{ id: "c1/2", name: "bash", status: "error", durationMs: 50 },
						],
					},
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		});
		expect(normalRes).toBeUndefined();
		expect(state.lastIncidentStep?.receipt.status).toBe("executed");

		// 2. Parallel [codemode ok, codemode blocked with fix] => partial(blocked) & 0 hints.
		const blockedRes = emit("turn_end", {
			outcome: "completed",
			messageEntryId: "m_blk",
			toolResultEntryIds: ["r_b1", "r_b2"],
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "cb1",
						name: "codemode",
						arguments: { code: "a" },
					},
					{
						type: "toolCall",
						id: "cb2",
						name: "codemode",
						arguments: { code: "b" },
					},
				],
			},
			toolResults: [
				{
					toolCallId: "cb1",
					toolName: "codemode",
					isError: false,
					content: [{ type: "text", text: "ok" }],
					details: { calls: [{ name: "bash", status: "ok" }] },
				},
				{
					toolCallId: "cb2",
					toolName: "codemode",
					isError: true,
					content: [
						{
							type: "text",
							text: JSON.stringify({
								blocked: true,
								code: "E101",
								fix: "remove sleep",
							}),
						},
					],
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		});
		expect(blockedRes).toBeUndefined();
		expect(state.lastIncidentStep?.receipt.status).toBe("partial");
		expect(state.lastIncidentStep?.receipt.partialCause).toBe("blocked");

		// 3. Parallel [read ok, write length-truncated] => partial(truncated), never "timed out".
		const truncPartial = resolveReceipt({
			calls: [
				{ callId: "p1", toolName: "read", hasArgs: true },
				{ callId: "p2", toolName: "write", hasArgs: false },
			],
			results: [
				{ callId: "p1", toolName: "read", isError: false, executed: true },
				{
					callId: "p2",
					toolName: "write",
					isError: true,
					hostRejectedNotRun: true,
				},
			],
			stopReason: "length",
			trustedSource: true,
		});
		expect(truncPartial.status).toBe("partial");
		expect(truncPartial.partialCause).toBe("truncated");
		const truncHint = formatHint({
			kind: "exec_partial",
			partialCause: truncPartial.partialCause,
			finishedCount: truncPartial.finishedCount,
			failedIndex: truncPartial.failedIndex,
		});
		expect(truncHint.text).toContain("not run");
		expect(truncHint.text).not.toContain("timed out");

		// 4. Aborted codemode (isError: true, non-timeout) after 1 ok call => partial(error).
		const errPartial = emit("turn_end", {
			outcome: "completed",
			messageEntryId: "m_err",
			toolResultEntryIds: ["r_err"],
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{
						type: "toolCall",
						id: "ce1",
						name: "codemode",
						arguments: { code: "x" },
					},
				],
			},
			toolResults: [
				{
					toolCallId: "ce1",
					toolName: "codemode",
					isError: true,
					content: [
						{ type: "text", text: "Script failed\nScript error:\nTypeError" },
					],
					details: {
						calls: [
							{ id: "ce1/1", name: "write", status: "ok", durationMs: 20 },
							{ id: "ce1/2", name: "cm_pty", status: "error", durationMs: 10 },
						],
					},
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		}) as { entries: Array<{ content: string }> };
		expect(errPartial.entries[0]?.content).toContain("Call 2 failed.");
		expect(errPartial.entries[0]?.content).not.toContain("timed out");

		// 5. Deadline on ordinary non-error call must NOT claim "saved result from call 1".
		const dlState: IncidentState = {
			phase: "ACTIVE",
			truncStreak: 0,
			budgetHitStreak: 0,
			extraContinueUsed: false,
			repeatHintEmitted: false,
			duplicateFailureCount: 0,
			lastFailure: null,
			envEpoch: 0,
			seenEventIds: [],
			lastBranchId: "main",
		};
		const dlOrdinary = stepIncident({
			state: dlState,
			facts: {
				sessionId: "s_dl",
				branchId: "main",
				messageEntryId: "m_dl1",
				outcome: "completed",
				stopReason: "toolUse",
				trustedSource: true,
				trustedBudgetHit: false,
				willContinue: true,
				externalContinue: false,
				nowMs: 9_000,
				sessionStartMs: 0,
				sessionDeadlineSec: 10,
				calls: [{ callId: "c1", toolName: "codemode", hasArgs: true }],
				results: [{ callId: "c1", toolName: "codemode", isError: false }],
			},
		});
		expect(dlOrdinary.hint.text).toBe(
			"1s left. Use verified results. Finish now.",
		);
		expect(dlOrdinary.hint.text).not.toContain("call 1");

		// Verified savedCallIndex / hasSavedResult still emits call N.
		const dlSaved = stepIncident({
			state: dlState,
			facts: {
				sessionId: "s_dl",
				branchId: "main",
				messageEntryId: "m_dl2",
				outcome: "completed",
				stopReason: "toolUse",
				trustedSource: true,
				trustedBudgetHit: false,
				willContinue: true,
				externalContinue: false,
				nowMs: 9_000,
				sessionStartMs: 0,
				sessionDeadlineSec: 10,
				calls: [
					{ callId: "c1", toolName: "read", hasArgs: true },
					{ callId: "c2", toolName: "bash", hasArgs: true },
				],
				results: [
					{ callId: "c1", toolName: "read", isError: false },
					{
						callId: "c2",
						toolName: "bash",
						isError: false,
						hasSavedResult: true,
					},
				],
			},
		});
		expect(dlSaved.hint.text).toBe(
			"1s left. Use the saved result from call 2. Finish now.",
		);
	});
});
