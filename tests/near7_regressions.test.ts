import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type ProjectedEntryLike,
	planTurnBoundary,
	selectEpochActions,
} from "../src/engines/epoch.ts";
import {
	computeDynamicBand,
	initTelemetryState,
} from "../src/estimators/telemetry.ts";
import { ctxSnrPlugin } from "../src/extensions/ctx_snr_plugin.ts";

function buildHeavyHistory(count: number): ProjectedEntryLike[] {
	const entries: ProjectedEntryLike[] = [];
	for (let i = 0; i < count; i += 1) {
		entries.push({
			sourceEntry: { id: `a_${i}`, type: "message" },
			messages: [
				{
					role: "assistant",
					provider: "llama.cpp",
					content: [
						{
							type: "thinking",
							thinking: "reasoning step ".repeat(350),
							thinkingSignature: "reasoning_content",
						},
						{
							type: "toolCall",
							id: `tc_${i}`,
							name: "bash",
							arguments: { command: `cmd_${i}` },
						},
					],
				},
			],
		});
		entries.push({
			sourceEntry: { id: `tr_${i}`, type: "message" },
			messages: [
				{
					role: "toolResult",
					toolCallId: `tc_${i}`,
					toolName: "bash",
					content: [{ type: "text", text: `line_${i}_${"x".repeat(4_800)}` }],
				},
			],
		});
	}
	return entries;
}

describe("near7 regressions: epoch estimation & deadline guard", () => {
	test("trusts authoritative reportedCtxTok over hex-inflated rhoHat reconstruction", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-near7-epo-"));
		try {
			const model = {
				provider: "llama.cpp",
				id: "local-262k",
				contextWindow: 262_144,
				cost: { input: 0, cacheRead: 0 },
			};
			// High rhoHat (0.63) inflates ~294k chars into ~185k reconstructedTok (> triggerTok 176,685),
			// while authoritative reportedCtxTok is only 123,000 (~47% occupancy).
			const band = computeDynamicBand(
				initTelemetryState({ initialRho: 0.63 }),
				model,
				0.35,
			);
			const entries = buildHeavyHistory(29);
			const res = selectEpochActions({
				entries,
				epoch: 0,
				band,
				reportedCtxTok: 123_000,
				spillDir: tmpDir,
				sessionId: "s_auth",
			});
			expect(res.triggered).toBe(false);
			expect(res.skipReason).toBe("below_trigger");
			expect(res.currentTok).toBe(123_000);

			// Omitted / 0 reportedCtxTok still falls back to reconstructedTok.
			const fallbackRes = selectEpochActions({
				entries,
				epoch: 0,
				band,
				skipDiskWrite: true,
			});
			expect(fallbackRes.currentTok).toBeGreaterThan(band.triggerTok);
			expect(fallbackRes.triggered).toBe(true);

			// Down-calibrates reclaim accounting when reconstructedTok > reportedCtxTok.
			const overEstRes = selectEpochActions({
				entries: buildHeavyHistory(45),
				epoch: 0,
				band,
				reportedCtxTok: 180_000,
				spillDir: tmpDir,
				sessionId: "s_cal",
			});
			expect(overEstRes.triggered).toBe(true);
			expect(overEstRes.reclaimedTok).toBeGreaterThan(0);
			expect(overEstRes.reclaimedTok).toBeLessThan(120_000);
			expect(overEstRes.projectedTok).toBe(180_000 - overEstRes.reclaimedTok);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("skips non-emergency compaction when deadline is imminent, allows >=90% emergency", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-near7-dl-"));
		try {
			const model = {
				provider: "llama.cpp",
				id: "local-262k",
				contextWindow: 262_144,
				cost: { input: 0, cacheRead: 0 },
			};
			const entries = buildHeavyHistory(35);
			const common = {
				entries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				model,
				pressure: 0.35,
				willContinue: true,
				spillDir: tmpDir,
				sessionId: "s_dl_guard",
				sessionStartMs: 0,
				sessionDeadlineSec: 1_080,
				nowMs: (1_080 - 150) * 1_000,
			};

			// 72% occupancy with 150s remaining -> skip compaction to preserve KV cache.
			const guarded = planTurnBoundary({
				...common,
				currentTok: 188_000,
			});
			expect(guarded.compactionPlan.triggered).toBe(false);
			expect(guarded.compactionPlan.skipReason).toBe("deadline_imminent");

			// >=90% emergency overflow still compacts even inside guard window.
			const emergency = planTurnBoundary({
				...common,
				currentTok: 238_000,
			});
			expect(emergency.compactionPlan.triggered).toBe(true);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("near7 regressions: stagnation & comment-spill detection", () => {
	function makeAssistPlugin() {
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
			contextWindow: 262_144,
		};
		const state = ctxSnrPlugin(api, { assistMode: "assist", model });
		const emit = (ev: string, payload: unknown) => {
			let last: unknown;
			for (const fn of handlers.get(ev) ?? []) last = fn(payload, { model });
			return last;
		};
		emit("session_start", {});
		return { state, emit };
	}

	test("detects identical-output loops under budgetHitStreak=3 ignoring Wall time jitter", () => {
		const { emit } = makeAssistPlugin();
		const runBudgetTurn = (turn: number, wallSec: string, body: string) =>
			emit("turn_end", {
				outcome: "completed",
				messageEntryId: `m_${turn}`,
				toolResultEntryIds: [`r_${turn}`],
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{
							type: "thinking",
							thinking: "reasoning\nreasoning_budget=0; action=conclude\n",
						},
						{
							type: "toolCall",
							id: `c_${turn}`,
							name: "codemode",
							arguments: { code: `run(${turn});` },
						},
					],
				},
				toolResults: [
					{
						toolCallId: `c_${turn}`,
						toolName: "codemode",
						isError: false,
						content: [
							{
								type: "text",
								text: `Script completed\nWall time ${wallSec} seconds\nOutput:\n\n${body}`,
							},
						],
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			}) as { entries?: Array<{ content: string }> } | undefined;

		// Turn 1: baseline output (budgetHitStreak=1) -> 0 hints
		expect(runBudgetTurn(1, "0.2", "SAME_500_ERR")).toBeUndefined();
		// Turn 2: identical output (budgetHitStreak=2) -> 0 hints (streak < 3)
		expect(runBudgetTurn(2, "0.3", "SAME_500_ERR")).toBeUndefined();
		// Turn 3: identical output (budgetHitStreak=3) -> emits unchanged repeat_fail
		const t3 = runBudgetTurn(3, "0.4", "SAME_500_ERR");
		expect(t3?.entries?.[0]?.content).toBe(
			"Same output twice. Change one input or pivot approach.",
		);
		// Turn 4: still identical -> deduplicated/silent
		expect(runBudgetTurn(4, "0.5", "SAME_500_ERR")).toBeUndefined();
		// Turn 5: genuinely new output clears repeatHintEmitted
		expect(runBudgetTurn(5, "0.2", "NEW_OBSERVATION_200")).toBeUndefined();
	});

	test("detects consecutive comment-spill under budgetHitStreak=3 without false positives", () => {
		const { emit } = makeAssistPlugin();
		const commentHeavy = `${"// pondering step\n".repeat(90)}return 1;`;
		const runTurn = (turn: number, code: string, body: string) =>
			emit("turn_end", {
				outcome: "completed",
				messageEntryId: `mc_${turn}`,
				toolResultEntryIds: [`rc_${turn}`],
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						{
							type: "thinking",
							thinking: "reasoning\nreasoning_budget=0; action=conclude\n",
						},
						{
							type: "toolCall",
							id: `cc_${turn}`,
							name: "codemode",
							arguments: { code },
						},
					],
				},
				toolResults: [
					{
						toolCallId: `cc_${turn}`,
						toolName: "codemode",
						isError: false,
						content: [{ type: "text", text: `Output:\n${body}` }],
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			}) as
				| { entries?: Array<{ content: string }>; continue: boolean }
				| undefined;

		// Turn 1: clean budget hit -> 0 hints
		expect(runTurn(1, "return 1;", "res_1")).toBeUndefined();
		// Turn 2: first comment spill (streak=1) -> 0 hints
		expect(runTurn(2, commentHeavy, "res_2")).toBeUndefined();
		// Turn 3: second consecutive comment spill at budgetHitStreak=3 -> emits once, no extra continue
		const t3 = runTurn(3, commentHeavy, "res_3");
		expect(t3?.continue).toBe(false);
		expect(t3?.entries?.[0]?.content).toBe(
			"Budget hit with mostly comments. Send one short code probe.",
		);
		// Turn 4: productive low-comment turn -> 0 hints
		expect(runTurn(4, "return 2;", "res_4")).toBeUndefined();
	});

	test("bounds incident-state persistence under 16 KiB over 200 turns and restores streaks on reload", () => {
		const runSession = (mixedIncidents: boolean) => {
			const handlers = new Map<
				string,
				Array<(...args: unknown[]) => unknown>
			>();
			const branch: Array<Record<string, unknown>> = [];
			let incidentBytes = 0;
			let incidentCount = 0;
			const api: Parameters<typeof ctxSnrPlugin>[0] = {
				on: (ev, fn) => {
					const list = handlers.get(ev) ?? [];
					list.push(fn as (...args: unknown[]) => unknown);
					handlers.set(ev, list);
				},
				registerFlag: () => {},
				getFlag: () => undefined,
				appendEntry: (customType, data) => {
					branch.push({ type: "custom", customType, data });
					if (customType === "pi-adafastfailcpt:incident-state") {
						incidentCount += 1;
						incidentBytes += Buffer.byteLength(JSON.stringify(data), "utf8");
					}
				},
			};
			const emit = (ev: string, payload: unknown, ctx: unknown) => {
				let last: unknown;
				for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
				return last;
			};
			const model = {
				provider: "llama.cpp",
				id: "local",
				contextWindow: 131_072,
			};
			const state = ctxSnrPlugin(api, {
				assistMode: "assist",
				model,
				sessionStartMs: Date.now() - 10_000,
				hardCaps: { sessionDeadlineSec: 1200 },
			});
			const sessionManager = { getBranch: () => branch };
			emit("session_start", {}, { model, sessionManager });

			const commentHeavy = `${"// pondering\n".repeat(90)}return 1;`;
			for (let t = 1; t <= 200; t += 1) {
				emit("turn_start", { turnIndex: t }, { model, sessionManager });
				const mode = mixedIncidents ? t % 5 : 0;
				const isTrunc = mode === 1;
				const isBudgetHit = mode === 2 || mode === 3;
				const useComment = mode === 3;
				emit(
					"turn_end",
					{
						outcome: "completed",
						messageEntryId: `uuid-turn-${t}`,
						toolResultEntryIds: [`res-turn-${t}`],
						message: {
							role: "assistant",
							stopReason: isTrunc ? "length" : "toolUse",
							content: [
								...(isBudgetHit
									? [
											{
												type: "thinking",
												thinking:
													"thinking\nreasoning_budget=0; action=conclude\n",
											},
										]
									: []),
								{
									type: "toolCall",
									id: `tc_${t}`,
									name: "codemode",
									arguments: {
										code: useComment ? commentHeavy : `print(${t})`,
									},
								},
							],
						},
						toolResults: isTrunc
							? []
							: [
									{
										toolCallId: `tc_${t}`,
										toolName: "codemode",
										isError: false,
										content: [{ type: "text", text: `Output:\nok_${t}` }],
									},
								],
						entries: [],
						continue: false,
						context: { contextEntries: [] },
					},
					{ model, sessionManager },
				);
			}
			return { state, branch, incidentBytes, incidentCount, emit, model };
		};

		const quiet = runSession(false);
		expect(quiet.incidentCount).toBe(0);
		expect(quiet.incidentBytes).toBe(0);

		const mixed = runSession(true);
		expect(mixed.incidentBytes).toBeGreaterThan(0);
		expect(mixed.incidentBytes).toBeLessThanOrEqual(12_288);
		expect(mixed.incidentBytes).toBeLessThanOrEqual(16_384);

		// Verify session reload restores persisted incident fields faithfully.
		const expectedTrunc = mixed.state.nlState.incident?.truncStreak ?? 0;
		const expectedBudget = mixed.state.nlState.incident?.budgetHitStreak ?? 0;
		const expectedComment =
			mixed.state.nlState.incident?.commentSpillStreak ?? 0;
		const expectedExtra =
			mixed.state.nlState.incident?.extraContinueUsed ?? false;
		const expectedPhase = mixed.state.nlState.phase;

		const handlers2 = new Map<string, Array<(...args: unknown[]) => unknown>>();
		const reloaded = ctxSnrPlugin(
			{
				on: (ev, fn) => {
					const list = handlers2.get(ev) ?? [];
					list.push(fn as (...args: unknown[]) => unknown);
					handlers2.set(ev, list);
				},
				registerFlag: () => {},
				getFlag: () => undefined,
				appendEntry: () => {},
			},
			{
				assistMode: "assist",
				model: mixed.model,
				sessionStartMs: Date.now() - 10_000,
				hardCaps: { sessionDeadlineSec: 1200 },
			},
		);
		for (const fn of handlers2.get("session_start") ?? []) {
			fn(
				{},
				{
					model: mixed.model,
					sessionManager: { getBranch: () => mixed.branch },
				},
			);
		}
		expect(reloaded.nlState.phase).toBe(expectedPhase);
		expect(reloaded.nlState.incident?.truncStreak).toBe(expectedTrunc);
		expect(reloaded.nlState.incident?.budgetHitStreak).toBe(expectedBudget);
		expect(reloaded.nlState.incident?.commentSpillStreak).toBe(expectedComment);
		expect(reloaded.nlState.incident?.extraContinueUsed).toBe(expectedExtra);
		expect(
			(reloaded.nlState.incident?.seenEventIds ?? []).length,
		).toBeLessThanOrEqual(4);
	});

	test("supports Pi 1.10 empty envelope passthrough, auto mid-log errors, inner exit codes, and skips double-spill", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "near7-adm-"));
		try {
			const makeHost = (assistMode: "legacy" | "shadow" | "assist") => {
				const handlers = new Map<
					string,
					Array<(...args: unknown[]) => unknown>
				>();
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
				ctxSnrPlugin(api, {
					assistMode,
					model,
					pressure: 0.9,
					spillDir: path.join(tmpDir, assistMode),
					sessionStartMs: Date.now() - 5_000,
				});
				const emit = (
					ev: string,
					payload: unknown,
					ctx: unknown = { model },
				) => {
					let last: unknown;
					for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
					return last;
				};
				emit("session_start", {}, { model });
				return { emit, model };
			};

			// 1. Pi 1.10 empty envelope unlocks authorized passthrough in assist only.
			const envPayload = {
				toolName: "codemode",
				toolCallId: "env_1",
				isError: false,
				content: [
					{
						type: "text",
						text: "Script completed\nWall time 0.1 seconds\nOutput:\n",
					},
				],
				details: {
					calls: [
						{
							readOnly: true,
							passthroughAllowed: true,
							status: "ok",
							output: "PI110_PASSTHROUGH_OK",
						},
					],
				},
			};
			expect(makeHost("assist").emit("tool_result", envPayload)).toMatchObject({
				content: [{ type: "text", text: "PI110_PASSTHROUGH_OK" }],
			});
			expect(
				makeHost("legacy").emit("tool_result", envPayload),
			).toBeUndefined();
			expect(
				makeHost("shadow").emit("tool_result", envPayload),
			).toBeUndefined();

			// 2. Auto mid-log error detection extracts mid-log Traceback + ValueError in assist without explicit errorByteRange.
			const makeNoiseLine = (i: number) =>
				`iter=${i} val=${((i * 2654435761) >>> 0).toString(16)}\n`;
			const head = Array.from({ length: 650 }, (_, i) => makeNoiseLine(i)).join(
				"",
			);
			const errBlock =
				'Traceback (most recent call last):\n  File "solve.py", line 42\nValueError: bad oracle modulus\n';
			const tail = Array.from({ length: 650 }, (_, i) =>
				makeNoiseLine(1000 + i),
			).join("");
			const largeLog = `${head}${errBlock}${tail}`;

			const assistOut = makeHost("assist").emit("tool_result", {
				toolName: "codemode",
				toolCallId: "mid_err_1",
				isError: false,
				content: [{ type: "text", text: largeLog }],
				details: { calls: [{ status: "error" }] },
			}) as { content: Array<{ text: string }> };
			const legacyOut = makeHost("legacy").emit("tool_result", {
				toolName: "codemode",
				toolCallId: "mid_err_1",
				isError: false,
				content: [{ type: "text", text: largeLog }],
				details: { calls: [{ status: "error" }] },
			}) as { content: Array<{ text: string }> };
			const shadowOut = makeHost("shadow").emit("tool_result", {
				toolName: "codemode",
				toolCallId: "mid_err_1",
				isError: false,
				content: [{ type: "text", text: largeLog }],
				details: { calls: [{ status: "error" }] },
			}) as { content: Array<{ text: string }> };

			expect(assistOut.content[0]?.text).toContain("...[error_context]...");
			expect(assistOut.content[0]?.text).toContain(
				"Traceback (most recent call last)",
			);
			// details.calls status=error sets exit_code: 1 even when outer isError=false
			expect(assistOut.content[0]?.text).toContain('"exit_code":1,');
			expect(legacyOut.content[0]?.text).not.toContain("...[error_context]...");
			expect(shadowOut.content[0]?.text).not.toContain("...[error_context]...");
			const normalizePtr = (s: string) =>
				s
					.replace(/"ptr":"[^"]+"/g, '"ptr":"PTR"')
					.replace(/'--','[^']+'/g, "'--','PTR'")
					.replace(/'--' '[^']+'/g, "'--' 'PTR'")
					.replace(/"restore":"[^"]+"/g, '"restore":"RESTORE"')
					.replace(/"restore_argv":\[[^\]]+\]/g, '"restore_argv":[]')
					.replace(
						/\.\.\.\[spilled ([^\]]+?) -> [^\]]+\]\.\.\./g,
						"...[spilled $1 -> PTR]...",
					);
			expect(normalizePtr(shadowOut.content[0]?.text ?? "")).toBe(
				normalizePtr(legacyOut.content[0]?.text ?? ""),
			);

			// 3. Inner {"timed_out":true,"exit_code":124} propagates exit_code: 124 on spill.
			const innerTimeoutHead =
				'Script completed\nWall time 30.1 seconds\nOutput:\n{"domain":"program","timed_out":true,"exit_code":124}\n';
			const timeoutOut = makeHost("assist").emit("tool_result", {
				toolName: "codemode",
				toolCallId: "mid_to_1",
				isError: false,
				content: [{ type: "text", text: `${innerTimeoutHead}${largeLog}` }],
			}) as { content: Array<{ text: string }> };
			expect(timeoutOut.content[0]?.text).toContain('"exit_code":124,');

			// 4. Already-spilled ctx_ptr tool result is never double-spilled.
			const preSpilled = JSON.stringify({
				ctx_ptr: true,
				ptr: path.join(tmpDir, "already.log"),
				bytes: 50_000,
				est_tok: 21_000,
				gz_ratio: 0.4,
				uniq_line_ratio: 0.9,
				entropy: 0.6,
				exit_code: 0,
				cmd_sig: "x",
				anchors: [],
				restore: "sed -n '1,10p' already.log",
			});
			const bigPtrText = `${preSpilled}\n...[spilled]...\n${"Z".repeat(30_000)}`;
			const ptrRes = makeHost("assist").emit("tool_result", {
				toolName: "codemode",
				toolCallId: "ptr_1",
				isError: false,
				content: [{ type: "text", text: bigPtrText }],
			});
			expect(ptrRes).toBeUndefined();
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
