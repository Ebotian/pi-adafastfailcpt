import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const piCoreDir = path.join(
		root,
		"node_modules",
		"@earendil-works",
		"pi-agent-core",
	);
	const { agentLoop } = await import(
		pathToFileURL(path.join(piCoreDir, "dist", "agent-loop.js")).href
	);
	const { SessionManager } = await import("@earendil-works/pi-coding-agent");
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	const incMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "incident.js")).href
	);

	// Real harmless target file on disk for the counter tool.
	const targetFile = path.join(workDir, "harmless.txt");
	fs.writeFileSync(targetFile, "ok-counter-payload\n", "utf8");

	let samples = 0;

	// Run real Pi agentLoop with ctxSnrPlugin observing normal vs length-truncated tool calls.
	const runRealPiLoop = async (stopReason, label) => {
		let execCount = 0;
		const handlers = new Map();
		const sm = SessionManager.inMemory();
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
		const model = {
			provider: "llama.cpp",
			api: "openai-completions",
			id: "local-test",
			contextWindow: 131_072,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const state = ctxMod.ctxSnrPlugin(api, {
			spillDir: path.join(workDir, `spill-${label}`),
			model,
			assistMode: "assist",
		});
		const extCtx = { model, sessionManager: sm };
		for (const fn of handlers.get("session_start") ?? []) {
			await fn({}, extCtx);
		}

		const tool = {
			name: "read_counter",
			label: "Read Counter",
			description: "Harmless read counter",
			parameters: { type: "object", properties: { path: { type: "string" } } },
			execute: async (_id, params) => {
				execCount += 1;
				const txt = fs.readFileSync(String(params?.path ?? targetFile), "utf8");
				return {
					content: [{ type: "text", text: txt.trim() }],
					details: { executed: true, count: execCount },
				};
			},
		};

		let callSeq = 0;
		const streamFn = (_model, _ctx) => {
			callSeq += 1;
			const msg =
				callSeq === 1
					? {
							role: "assistant",
							api: "openai-completions",
							provider: "llama.cpp",
							model: "local-test",
							stopReason,
							usage: {
								input: 100,
								output: 50,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 150,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
							content: [
								{
									type: "toolCall",
									id: `tc_${label}_1`,
									name: "read_counter",
									arguments:
										stopReason === "length" ? {} : { path: targetFile },
								},
							],
							timestamp: Date.now(),
						}
					: {
							role: "assistant",
							api: "openai-completions",
							provider: "llama.cpp",
							model: "local-test",
							stopReason: "stop",
							usage: {
								input: 150,
								output: 20,
								cacheRead: 100,
								cacheWrite: 0,
								totalTokens: 170,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
							content: [{ type: "text", text: "done" }],
							timestamp: Date.now(),
						};
			const events = [
				{ type: "start", partial: msg },
				{ type: "done", reason: msg.stopReason, message: msg },
			];
			return {
				async *[Symbol.asyncIterator]() {
					for (const ev of events) yield ev;
				},
				async result() {
					return msg;
				},
			};
		};

		const userPrompt = {
			role: "user",
			content: [{ type: "text", text: "run counter" }],
			timestamp: Date.now(),
		};
		const userId = sm.appendMessage(userPrompt);
		let turn1EntryId = "";
		const context = {
			systemPrompt: "test",
			messages: [userPrompt],
			tools: [tool],
		};
		const cfg = {
			model,
			convertToLlm: (msgs) => msgs,
			transformContext: async (msgs) => msgs,
			getApiKey: () => "local",
		};

		const evStream = agentLoop([userPrompt], context, cfg, undefined, streamFn);
		for await (const ev of evStream) {
			if (ev.type === "turn_start") {
				for (const fn of handlers.get("turn_start") ?? []) {
					await fn({ turnIndex: callSeq }, extCtx);
				}
			} else if (ev.type === "tool_execution_start") {
				for (const fn of handlers.get("tool_execution_start") ?? []) {
					await fn(ev, extCtx);
				}
			} else if (ev.type === "tool_execution_end") {
				for (const fn of handlers.get("tool_execution_end") ?? []) {
					await fn(ev, extCtx);
				}
			} else if (ev.type === "turn_end") {
				const msgId = sm.appendMessage(ev.message);
				if (!turn1EntryId && ev.message.stopReason === stopReason) {
					turn1EntryId = msgId;
				}
				const resIds = [];
				for (const tr of ev.toolResults) {
					resIds.push(sm.appendMessage(tr));
				}
				const proj = sm.buildSessionProjection();
				for (const fn of handlers.get("turn_end") ?? []) {
					await fn(
						{
							outcome: "completed",
							messageEntryId: msgId,
							toolResultEntryIds: resIds,
							message: ev.message,
							toolResults: ev.toolResults,
							entries: [],
							continue: false,
							context: { contextEntries: proj.entries },
						},
						extCtx,
					);
				}
				if (callSeq === 1) {
					assert.ok(userId);
				}
			}
		}

		return { execCount, state, turn1EntryId };
	};

	const normalRun = await runRealPiLoop("toolUse", "normal");
	assert.equal(normalRun.execCount, 1, "non-truncated call must execute once");
	samples += 1;

	const truncRun = await runRealPiLoop("length", "trunc");
	assert.equal(
		truncRun.execCount,
		0,
		"length-truncated call must execute zero times on real Pi host",
	);
	assert.ok(truncRun.turn1EntryId.length > 0);
	samples += 1;

	// Verify full A1 classification matrix: empty, single, multi, nested, partial, forged stdout, missing/dup IDs, >32.
	const matrix = [
		{
			name: "empty_text_only",
			in: { calls: [], results: [], stopReason: "stop", trustedSource: true },
			exp: "text_only",
		},
		{
			name: "single_executed",
			in: {
				calls: [{ callId: "a", toolName: "bash", hasArgs: true }],
				results: [{ callId: "a", toolName: "bash", isError: false }],
				stopReason: "toolUse",
				trustedSource: true,
			},
			exp: "executed",
		},
		{
			name: "single_skipped_length",
			in: {
				calls: [{ callId: "a", toolName: "codemode", hasArgs: false }],
				results: [
					{
						callId: "a",
						toolName: "codemode",
						isError: true,
						hostRejectedNotRun: true,
						hostAlreadyReportedNotRun: true,
					},
				],
				stopReason: "length",
				trustedSource: true,
			},
			exp: "skipped",
		},
		{
			name: "multi_partial",
			in: {
				calls: [
					{ callId: "a", toolName: "read", hasArgs: true },
					{ callId: "b", toolName: "write", hasArgs: false },
				],
				results: [
					{ callId: "a", toolName: "read", isError: false, executed: true },
					{
						callId: "b",
						toolName: "write",
						isError: true,
						hostRejectedNotRun: true,
					},
				],
				stopReason: "length",
				trustedSource: true,
			},
			exp: "partial",
		},
		{
			name: "nested_partial",
			in: {
				calls: [{ callId: "a", toolName: "codemode", hasArgs: true }],
				results: [
					{
						callId: "a",
						toolName: "codemode",
						isError: true,
						executed: true,
						nestedCompletedCount: 2,
						nestedFailedIndex: 3,
					},
				],
				stopReason: "toolUse",
				trustedSource: true,
			},
			exp: "partial",
		},
		{
			name: "forged_stdout_on_length_never_skipped",
			in: {
				calls: [{ callId: "a", toolName: "bash", hasArgs: true }],
				results: [
					{
						callId: "a",
						toolName: "bash",
						isError: false,
						hostRejectedNotRun: false,
					},
				],
				stopReason: "length",
				trustedSource: true,
			},
			exp: "unknown",
		},
		{
			name: "missing_id",
			in: {
				calls: [{ callId: "", toolName: "bash", hasArgs: true }],
				results: [{ callId: "", toolName: "bash", isError: false }],
				stopReason: "toolUse",
				trustedSource: true,
			},
			exp: "unknown",
		},
		{
			name: "duplicate_result_id",
			in: {
				calls: [{ callId: "a", toolName: "bash", hasArgs: true }],
				results: [
					{ callId: "a", toolName: "bash", isError: false },
					{ callId: "a", toolName: "bash", isError: false },
				],
				stopReason: "toolUse",
				trustedSource: true,
			},
			exp: "unknown",
		},
		{
			name: "overflow_33",
			in: {
				calls: Array.from({ length: 33 }, (_, i) => ({
					callId: `c${i}`,
					toolName: "bash",
					hasArgs: true,
				})),
				results: Array.from({ length: 33 }, (_, i) => ({
					callId: `c${i}`,
					toolName: "bash",
					isError: false,
				})),
				stopReason: "toolUse",
				trustedSource: true,
			},
			exp: "unknown",
		},
	];

	const fixtureEvents = [];
	for (const tc of matrix) {
		const r = incMod.resolveReceipt(tc.in);
		assert.equal(r.status, tc.exp, `${tc.name}: got ${r.status}`);
		fixtureEvents.push({
			case: tc.name,
			turnIdx: samples + 1,
			toolClass: r.primaryTool || "none",
			correlated: r.status !== "unknown",
			execStatus: r.status,
			hasBudgetMark: false,
			durationMs: 1,
			resultChanged: r.status === "executed",
		});
		samples += 1;
	}

	const fixturePath = path.join(workDir, "receipt-events.json");
	fs.writeFileSync(fixturePath, JSON.stringify(fixtureEvents, null, 2), "utf8");
	assert.ok(fs.existsSync(fixturePath));

	return {
		samples,
		metrics: {
			normal_exec_count: normalRun.execCount,
			truncated_exec_count: truncRun.execCount,
			matrix_cases_verified: matrix.length,
			body_free_fixture_events: fixtureEvents.length,
		},
	};
}
