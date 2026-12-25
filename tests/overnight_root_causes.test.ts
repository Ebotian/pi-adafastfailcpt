import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	buildStateAnchor,
	type ProjectedEntryLike,
	planFailedTurnEdit,
	planTurnBoundary,
	STATE_ANCHOR_MAX_TOK,
	selectEpochActions,
} from "../src/engines/epoch.ts";
import type { BashOperationsLike } from "../src/engines/process.ts";
import {
	type IncidentState,
	stepIncident,
	type TurnFacts,
} from "../src/estimators/incident.ts";
import {
	computeDynamicBand,
	initTelemetryState,
	updatePrefillCostEwma,
} from "../src/estimators/telemetry.ts";
import { ctxSnrPlugin } from "../src/extensions/ctx_snr_plugin.ts";
import {
	failFastPlugin,
	type PiFailFastApiLike,
} from "../src/extensions/fail_fast_plugin.ts";

function makeEntry(
	id: string,
	message: ProjectedEntryLike["messages"][number],
): ProjectedEntryLike {
	return {
		sourceEntry: { id, type: "message", message },
		messages: [message],
	};
}

function makeHarness(
	opts: {
		assistMode?: "legacy" | "shadow" | "assist";
		sessionDeadlineSec?: number;
		sessionStartMs?: number;
		streamObserve?: boolean;
		spillDir?: string;
	} = {},
) {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const branch: Array<Record<string, unknown>> = [];
	const api: Parameters<typeof ctxSnrPlugin>[0] = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn as (...args: unknown[]) => unknown);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (customType, data) => {
			appended.push({ customType, data });
			branch.push({ type: "custom", customType, data });
		},
	};
	const model = {
		provider: "llama.cpp",
		api: "openai-completions",
		id: "local-262k",
		contextWindow: 262_144,
	};
	const sessionManager = {
		getSessionId: () => "sess_rc_test",
		getBranch: () => branch,
	};
	const state = ctxSnrPlugin(api, {
		assistMode: opts.assistMode ?? "assist",
		model,
		...(opts.sessionStartMs !== undefined
			? { sessionStartMs: opts.sessionStartMs }
			: {}),
		...(opts.streamObserve !== undefined
			? { streamObserve: opts.streamObserve }
			: {}),
		...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
		...(opts.sessionDeadlineSec !== undefined
			? { hardCaps: { sessionDeadlineSec: opts.sessionDeadlineSec } }
			: {}),
	});
	const emit = (ev: string, payload: unknown = {}, ctxOverride?: unknown) => {
		let last: unknown;
		for (const fn of handlers.get(ev) ?? []) {
			last = fn(payload, ctxOverride ?? { model, sessionManager });
		}
		return last;
	};
	emit("session_start", {});
	return { state, emit, appended, branch, model, sessionManager };
}

describe("overnight root-cause regressions (#1-#8)", () => {
	test("#1 prunes plain openai-completions thinkingSignature markers while protecting cryptographic signatures", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-rc1-"));
		try {
			const localModel = {
				provider: "llama.cpp",
				api: "openai-completions",
				id: "local-262k",
				contextWindow: 262_144,
				cost: { input: 0, cacheRead: 0 },
			};
			const longThink = "reasoning chain over symbols ".repeat(900);
			const makeAsst = (
				id: string,
				provider: string | undefined,
				thinkingSignature: unknown,
			) =>
				makeEntry(id, {
					role: "assistant",
					...(provider ? { provider } : {}),
					content: [
						{
							type: "thinking",
							thinking: longThink,
							...(thinkingSignature !== undefined ? { thinkingSignature } : {}),
						},
						{
							type: "toolCall",
							id: `tc_${id}`,
							name: "bash",
							arguments: { command: "echo ok" },
						},
					],
				});

			const entries: ProjectedEntryLike[] = [
				makeEntry("u0", {
					role: "user",
					content: [{ type: "text", text: "go" }],
				}),
				makeAsst("a_plain_rc", "llama.cpp", "reasoning_content"),
				makeAsst("a_plain_r", "llama.cpp", "reasoning"),
				makeAsst("a_plain_rt", "llama.cpp", "reasoning_text"),
				makeAsst("a_crypto", "llama.cpp", "EqoBCkYICRgCKkA_base64_sig"),
				makeAsst(
					"a_opaque",
					"llama.cpp",
					'{"field":"reasoning_content","reasoning_opaque":"enc"}',
				),
				makeAsst("a_details", "llama.cpp", '[{"type":"reasoning.encrypted"}]'),
				makeAsst("a_anth", "anthropic", "reasoning_content"),
				makeAsst("a_unk", undefined, "reasoning_content"),
				...Array.from({ length: 6 }, (_, i) =>
					makeEntry(`pad_${i}`, {
						role: "assistant",
						provider: "llama.cpp",
						content: [{ type: "text", text: "recent" }],
					}),
				),
			];

			const band = computeDynamicBand(
				initTelemetryState({ initialRho: 0.45 }),
				localModel,
				0.35,
			);
			const plan = selectEpochActions({
				entries,
				epoch: 0,
				band,
				reportedCtxTok: 190_000,
				spillDir: tmpDir,
				sessionId: "rc1",
			});
			expect(plan.triggered).toBe(true);
			expect(plan.strippedThinkIds).toContain("a_plain_rc");
			expect(plan.strippedThinkIds).toContain("a_plain_r");
			expect(plan.strippedThinkIds).toContain("a_plain_rt");
			expect(plan.strippedThinkIds).not.toContain("a_crypto");
			expect(plan.strippedThinkIds).not.toContain("a_opaque");
			expect(plan.strippedThinkIds).not.toContain("a_details");
			expect(plan.strippedThinkIds).not.toContain("a_anth");
			expect(plan.strippedThinkIds).not.toContain("a_unk");

			const plainTruncMsg = {
				role: "assistant",
				provider: "llama.cpp",
				stopReason: "length",
				content: [
					{
						type: "thinking",
						thinking: longThink,
						thinkingSignature: "reasoning_content",
					},
					{ type: "toolCall", id: "tc_f", name: "codemode", arguments: {} },
				],
			};
			const folded = planFailedTurnEdit({
				enabled: true,
				allowPruneThinking: true,
				entries: [makeEntry("m_trunc", plainTruncMsg)],
				messageEntryId: "m_trunc",
				message: plainTruncMsg,
				receiptStatus: "skipped",
				rhoHat: 0.45,
			});
			expect(folded).not.toBeNull();
			expect(folded?.edit.replacement?.content.map((b) => b.type)).toEqual([
				"toolCall",
			]);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("#2 calibrates prefill latency from TTFT while rejecting outliers and guarding net-negative late compactions", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-rc2-"));
		try {
			const tel0 = initTelemetryState({ initialPrefillMsPerTok: 0.8 });
			const telOutlier = updatePrefillCostEwma(tel0, {
				reprefillTokens: 100_000,
				reprefillMs: 1,
			});
			expect(telOutlier.prefillMsPerTokHat).toBe(0.8);

			const telSlow = updatePrefillCostEwma(tel0, {
				reprefillTokens: 100_000,
				reprefillMs: 160_000,
				cacheHitRatio: 0,
			});
			expect(telSlow.prefillMsPerTokHat).toBeGreaterThan(0.8);

			// Unprunable thinking + high projectedTok (140k) with 317s left -> net-negative reprefill skipped
			const entries: ProjectedEntryLike[] = [
				...Array.from({ length: 10 }, (_, i) =>
					makeEntry(`t_${i}`, {
						role: "toolResult",
						toolCallId: `c_${i}`,
						toolName: "read",
						content: [{ type: "text", text: "Z".repeat(12_000) }],
					}),
				),
				...Array.from({ length: 6 }, (_, i) =>
					makeEntry(`pad_${i}`, {
						role: "assistant",
						provider: "anthropic",
						content: [{ type: "text", text: "ok" }],
					}),
				),
			];
			const lateLowRoi = planTurnBoundary({
				entries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				currentTok: 185_000,
				model: {
					provider: "anthropic",
					id: "slow-local",
					contextWindow: 262_144,
					cost: { input: 0, cacheRead: 0 },
				},
				pressure: 0.35,
				telemetryState: initTelemetryState({
					initialRho: 0.45,
					initialPrefillMsPerTok: 1.3,
				}),
				willContinue: true,
				spillDir: tmpDir,
				sessionId: "rc2_late",
				sessionStartMs: 0,
				sessionDeadlineSec: 1_800,
				nowMs: (1_800 - 317) * 1_000,
			});
			expect(lateLowRoi.compactionPlan.triggered).toBe(false);
			expect(lateLowRoi.compactionPlan.skipReason).toBe("deadline_imminent");
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("#3 & #4 detects escaped-newline comment spills, does not spam on consecutive spills, and does not mute identical loops", () => {
		const { emit } = makeHarness({ assistMode: "assist", streamObserve: true });
		const escapedCommentCode = `await tools.bash({ command: "${"# thinking step\\n".repeat(95)}echo ok" });`;

		const fireTurn = (turn: number, code: string, out: string) =>
			emit("turn_end", {
				outcome: "completed",
				messageEntryId: `m_cs_${turn}`,
				toolResultEntryIds: [`r_cs_${turn}`],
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
							id: `c_cs_${turn}`,
							name: "codemode",
							arguments: { code },
						},
					],
				},
				toolResults: [
					{
						toolCallId: `c_cs_${turn}`,
						toolName: "codemode",
						isError: false,
						content: [{ type: "text", text: `Output:\n${out}` }],
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			}) as { entries?: Array<{ content: string }> } | undefined;

		// Turn 1: initial budget hit
		expect(fireTurn(1, "return 1;", "res_1")).toBeUndefined();
		// Turn 2: first escaped-newline comment spill
		expect(fireTurn(2, escapedCommentCode, "res_2")).toBeUndefined();
		// Turn 3: second escaped-newline comment spill -> emits comment_spill once
		const t3 = fireTurn(3, escapedCommentCode, "res_3");
		expect(t3?.entries?.[0]?.content).toBe(
			"Budget hit with mostly comments. Send one short code probe.",
		);
		// Turns 4-7: continuing comment spills with changing p4..p7 outputs must NOT spam repeat comment_spill hints
		for (let t = 4; t <= 7; t += 1) {
			const res = fireTurn(t, escapedCommentCode, `res_${t}`);
			expect(res).toBeUndefined();
		}
		// Turns 8-10: now outputs lock identically while still spilling comments -> must NOT mute unchanged loop hint!
		const t8 = fireTurn(8, escapedCommentCode, "LOCKED_OUTPUT");
		expect(t8).toBeUndefined();
		const t9 = fireTurn(9, escapedCommentCode, "LOCKED_OUTPUT");
		expect(t9?.entries?.[0]?.content).toBe(
			"Same output twice. Change one input or pivot approach.",
		);

		// Unit check: clean non-comment turn clears commentSpillHintEmitted so a later episode can fire again
		const st0: IncidentState = {
			phase: "ACTIVE",
			truncStreak: 0,
			budgetHitStreak: 3,
			extraContinueUsed: false,
			repeatHintEmitted: false,
			commentSpillHintEmitted: true,
			commentSpillStreak: 0,
			duplicateFailureCount: 0,
			lastFailure: null,
			envEpoch: 0,
			seenEventIds: [],
			lastBranchId: "main",
		};
		const cleanFacts: TurnFacts = {
			sessionId: "s",
			branchId: "main",
			messageEntryId: "m_clean",
			outcome: "completed",
			stopReason: "toolUse",
			trustedSource: true,
			trustedBudgetHit: false,
			willContinue: true,
			externalContinue: false,
			nowMs: 1000,
			calls: [{ callId: "c1", toolName: "codemode", hasArgs: true }],
			results: [{ callId: "c1", toolName: "codemode", isError: false }],
			trustedSuccess: true,
			resultChanged: true,
		};
		const cleared = stepIncident({ state: st0, facts: cleanFacts });
		expect(cleared.state.commentSpillHintEmitted).toBe(false);
	});

	test("#5 preserves verified_addrs_urls and failed_cmds alongside verbose compacted_ptrs in StateAnchor", () => {
		const entries: ProjectedEntryLike[] = [
			makeEntry("a0", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "k_ok",
						name: "bash",
						arguments: {
							command: "curl -sS https://target.example.test/check",
						},
					},
					{
						type: "toolCall",
						id: "k_err",
						name: "bash",
						arguments: { command: "python3 bad_probe.py" },
					},
				],
			}),
			makeEntry("r_ok", {
				role: "toolResult",
				toolCallId: "k_ok",
				toolName: "bash",
				isError: false,
				content: [
					{
						type: "text",
						text: "200 https://target.example.test/check 0x401122",
					},
				],
			}),
			makeEntry("r_err", {
				role: "toolResult",
				toolCallId: "k_err",
				toolName: "bash",
				isError: true,
				content: [{ type: "text", text: "Traceback" }],
			}),
		];
		const verbosePtrs = Array.from(
			{ length: 8 },
			(_, i) => `/var/spool/cm-out/sess_ptrs_${i}_${"b".repeat(52)}.log`,
		);
		const anchor = buildStateAnchor({
			epoch: 1,
			entries,
			compactedPtrs: verbosePtrs,
			rhoHat: 0.45,
		});
		const maxChars = Math.floor(STATE_ANCHOR_MAX_TOK / 0.535);
		expect(JSON.stringify(anchor).length).toBeLessThanOrEqual(maxChars);
		expect(anchor.verified_addrs_urls).toContain(
			"https://target.example.test/check",
		);
		expect(anchor.failed_cmds).toContain("python3 bad_probe.py");
		expect(anchor.compacted_ptrs.length).toBeGreaterThanOrEqual(2);
	});

	test("#6 guarantees phase transition persistence under 12 KiB and prevents aborted-turn duplicate entries", () => {
		const h = makeHarness({
			assistMode: "assist",
			sessionDeadlineSec: 1_000,
			sessionStartMs: Date.now() - 10_000,
		});
		const commentHeavy = `${"// pondering step\n".repeat(90)}return 1;`;

		// Oscillate streaks to build persisted bytes, then abort and verify no duplicate entry,
		// then cross deadline window and verify SOFT_CONCLUDE + HARD_STOP still persist <= 12 KiB.
		for (let t = 1; t <= 40; t += 1) {
			const isBudget = t % 4 !== 0;
			const isComment = t % 4 === 2 || t % 4 === 3;
			h.emit("turn_end", {
				outcome: "completed",
				messageEntryId: `m_p_${t}`,
				toolResultEntryIds: [`r_p_${t}`],
				message: {
					role: "assistant",
					stopReason: "toolUse",
					content: [
						...(isBudget
							? [
									{
										type: "thinking",
										thinking: "x\nreasoning_budget=0; action=conclude\n",
									},
								]
							: []),
						{
							type: "toolCall",
							id: `tc_p_${t}`,
							name: "codemode",
							arguments: { code: isComment ? commentHeavy : `print(${t})` },
						},
					],
				},
				toolResults: [
					{
						toolCallId: `tc_p_${t}`,
						toolName: "codemode",
						isError: false,
						content: [{ type: "text", text: `out_${t}` }],
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			});
		}

		const countBeforeAbort = h.appended.filter(
			(e) => e.customType === "pi-adafastfailcpt:incident-state",
		).length;
		h.emit("turn_end", {
			outcome: "aborted",
			messageEntryId: "m_aborted",
			toolResultEntryIds: [],
			message: { role: "assistant", stopReason: "aborted", content: [] },
			toolResults: [],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		});
		const countAfterAbort = h.appended.filter(
			(e) => e.customType === "pi-adafastfailcpt:incident-state",
		).length;
		expect(countAfterAbort).toBe(countBeforeAbort);

		// Advance clock past deadline offset into SOFT_CONCLUDE then HARD_STOP.
		const origNow = Date.now;
		Date.now = () => origNow() + 940_000;
		try {
			h.emit("turn_end", {
				outcome: "completed",
				messageEntryId: "m_dl_soft",
				toolResultEntryIds: [],
				message: { role: "assistant", stopReason: "stop", content: [] },
				toolResults: [],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			});
			expect(h.state.nlState.phase).toBe("SOFT_CONCLUDE");
			h.emit("turn_end", {
				outcome: "completed",
				messageEntryId: "m_dl_hard",
				toolResultEntryIds: [],
				message: { role: "assistant", stopReason: "stop", content: [] },
				toolResults: [],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			});
			expect(h.state.nlState.phase).toBe("HARD_STOP");
		} finally {
			Date.now = origNow;
		}

		const incEntries = h.appended.filter(
			(e) => e.customType === "pi-adafastfailcpt:incident-state",
		);
		const totalIncBytes = incEntries.reduce(
			(s, e) => s + Buffer.byteLength(JSON.stringify(e.data), "utf8"),
			0,
		);
		expect(totalIncBytes).toBeLessThanOrEqual(12_288);
		const lastPayload = incEntries.at(-1)?.data as { phase?: string };
		expect(lastPayload.phase).toBe("HARD_STOP");
	});

	test("#7 respects full HARD_STOP budget before deadline=0, then blocks and terminates, while clamping late bash/codemode caps", async () => {
		// Case A: HARD_STOP while remainingSec > 0 (+22s, +13s, +8s) allows finishing tool calls;
		// once remainingSec <= 0 (-1s), 1st call blocks without terminate and 2nd sets terminate: true.
		const origNow = Date.now;
		const startMs = origNow();
		try {
			const hGrace = makeHarness({
				assistMode: "assist",
				sessionDeadlineSec: 1_800,
				sessionStartMs: startMs,
			});
			hGrace.state.nlState = { phase: "HARD_STOP", incidentRecoveries: 0 };

			Date.now = () => startMs + (1_800 - 22) * 1_000;
			expect(
				hGrace.emit("tool_call", {
					toolCallId: "g1",
					toolName: "codemode",
					input: { code: "exploit()" },
				}),
			).toBeUndefined();
			Date.now = () => startMs + (1_800 - 13) * 1_000;
			expect(
				hGrace.emit("tool_call", {
					toolCallId: "g2",
					toolName: "cm_pty",
					input: { action: "send" },
				}),
			).toBeUndefined();
			Date.now = () => startMs + (1_800 - 8) * 1_000;
			expect(
				hGrace.emit("tool_call", {
					toolCallId: "g3",
					toolName: "write",
					input: { path: "flag.txt" },
				}),
			).toBeUndefined();

			Date.now = () => startMs + 1_801 * 1_000;
			const blk1 = hGrace.emit("tool_call", {
				toolCallId: "g4",
				toolName: "codemode",
				input: { code: "loop4()" },
			}) as { block?: boolean; terminate?: boolean };
			expect(blk1?.block).toBe(true);
			expect(blk1?.terminate).toBeUndefined();

			const blk2 = hGrace.emit("tool_call", {
				toolCallId: "g5",
				toolName: "codemode",
				input: { code: "loop5()" },
			}) as { block?: boolean; terminate?: boolean };
			expect(blk2?.block).toBe(true);
			expect(blk2?.terminate).toBe(true);

			// Case B: remainingSec <= -15s blocks + terminates immediately on 1st call
			const hCrit = makeHarness({
				assistMode: "assist",
				sessionDeadlineSec: 1_800,
				sessionStartMs: startMs,
			});
			hCrit.state.nlState = { phase: "HARD_STOP", incidentRecoveries: 0 };
			Date.now = () => startMs + 1_820 * 1_000;
			const critBlk = hCrit.emit("tool_call", {
				toolCallId: "c1",
				toolName: "codemode",
				input: { code: "late()" },
			}) as { block?: boolean; terminate?: boolean };
			expect(critBlk?.block).toBe(true);
			expect(critBlk?.terminate).toBe(true);
		} finally {
			Date.now = origNow;
		}

		// Case C: failFastPlugin clamps bash timeout & codemode timeout_ms near sessionDeadlineSec
		const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
		let bashDef:
			| { execute: (id: string, args: { command: string }) => Promise<unknown> }
			| undefined;
		let seenBashTimeout: number | undefined;
		const api: PiFailFastApiLike = {
			on: (k, f) => {
				const list = handlers.get(k) ?? [];
				list.push(f as (...args: unknown[]) => unknown);
				handlers.set(k, list);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			registerTool: (def) => {
				bashDef = def as typeof bashDef;
			},
		};
		const fakeOps: BashOperationsLike = {
			exec: async (_cmd, _cwd, opts) => {
				seenBashTimeout = opts.timeout;
				return { exitCode: 0 };
			},
		};
		await failFastPlugin(api, {
			sessionStartMs: Date.now() - 960_000,
			hardCaps: {
				sessionDeadlineSec: 1_000,
				maxBashSec: 180,
				maxCodemodeMs: 180_000,
			},
			piCodingAgent: {
				createLocalBashOperations: () => fakeOps,
				createBashToolDefinition: (_cwd, opts) => ({
					execute: async (_id: string, args: { command: string }) =>
						opts?.operations?.exec(args.command, ".", { onData: () => {} }),
				}),
			},
		});
		await bashDef?.execute("b1", { command: "sleep 1" });
		expect(seenBashTimeout).toBeDefined();
		expect(seenBashTimeout ?? 999).toBeLessThanOrEqual(45);

		const cmEv = {
			toolName: "codemode",
			toolCallId: "cm_dl",
			input: { code: '// @options: {"timeout_ms":180000}\nreturn 1;' },
		};
		for (const fn of handlers.get("tool_call") ?? []) {
			fn(cmEv, {});
		}
		expect(cmEv.input.code).not.toContain("180000");
	});

	test("#8 detects inner codemode timeouts with isError=false instead of treating them as trustedSuccess", () => {
		const { emit, state } = makeHarness({ assistMode: "assist" });
		const fireTimeout = (turn: number, elapsedMs: number, ptrName: string) =>
			emit("turn_end", {
				outcome: "completed",
				messageEntryId: `m_to_${turn}`,
				toolResultEntryIds: [`r_to_${turn}`],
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
							id: `c_to_${turn}`,
							name: "codemode",
							arguments: { code: `probe(${turn})` },
						},
					],
				},
				toolResults: [
					{
						toolCallId: `c_to_${turn}`,
						toolName: "codemode",
						isError: false,
						content: [
							{
								type: "text",
								text: `Script completed\nWall time ${(elapsedMs / 1000).toFixed(1)} seconds\nOutput:\n{"domain":"program","timed_out":true,"exit_code":124,"elapsed_ms":${elapsedMs},"ptr":"${ptrName}"}`,
							},
						],
						details: {
							calls: [
								{ name: "bash", status: "ok" },
								{ name: "bash", status: "error" },
							],
						},
					},
				],
				entries: [],
				continue: false,
				context: { contextEntries: [] },
			}) as { entries?: Array<{ content: string }> } | undefined;

		expect(fireTimeout(1, 180010, "/spill/a.log")).toBeUndefined();
		expect(state.nlState.incident?.lastFailure?.errorCode).toBe(
			"inner_timeout",
		);
		expect(fireTimeout(2, 180025, "/spill/b.log")).toBeUndefined();
		expect(state.nlState.incident?.duplicateFailureCount).toBe(2);
		const t3 = fireTimeout(3, 180040, "/spill/c.log");
		expect(t3?.entries?.[0]?.content).toBe(
			"Same error twice. Change one input and check the result.",
		);
	});
});
