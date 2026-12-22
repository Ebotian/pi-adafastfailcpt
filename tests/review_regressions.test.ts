import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRuntimeConfig } from "../src/core/config.ts";
import { admitToolOutput } from "../src/engines/admission.ts";
import {
	buildStateAnchor,
	evaluateNlWrapup,
	type ProjectedEntryLike,
	planTurnBoundary,
	STATE_ANCHOR_MAX_TOK,
} from "../src/engines/epoch.ts";
import {
	type BashOperationsLike,
	formatTimeoutReceipt,
	MAX_WATCHDOG_CAPTURE_BYTES,
	PROGRAM_TIMEOUT_TAIL_BYTES,
	wrapBashOperations,
} from "../src/engines/watchdog.ts";
import {
	ctxSnrPlugin,
	type PiExtensionContextLike,
	type PiToolResultEventLike,
	type PiTurnEndEventLike,
} from "../src/extensions/ctx_snr_plugin.ts";
import {
	failFastPlugin,
	type PiFailFastApiLike,
} from "../src/extensions/fail_fast_plugin.ts";

function makePlugin(spillDir: string, sessionId = "sess-1") {
	const handlers = new Map<
		string,
		(event: unknown, ctx: PiExtensionContextLike) => unknown
	>();
	const state = ctxSnrPlugin(
		{
			on: (k, f) => handlers.set(k, f),
			registerFlag: () => {},
			getFlag: () => undefined,
		},
		{ spillDir },
	);
	const ctx: PiExtensionContextLike = {
		sessionManager: { getSessionId: () => sessionId },
	};
	const fire = (k: string, e: unknown, overrideCtx?: PiExtensionContextLike) =>
		handlers.get(k)?.(e, overrideCtx ?? ctx);
	fire("session_start", {});
	fire("turn_start", { turnIndex: 0 });
	return { state, fire };
}

function makeEntry(
	id: string,
	message: ProjectedEntryLike["messages"][number],
): ProjectedEntryLike {
	return {
		sourceEntry: { id, type: "message", message },
		messages: [message],
	};
}

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("review regressions (#01-#12)", () => {
	test("#01 fail-closed spill on write error and missing spillDir; skipDiskWrite still simulates", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg01-"));
		try {
			const badDir = path.join(dir, "regular-file");
			writeFileSync(badDir, "not a dir");
			const raw = "X".repeat(70_000);

			const fast = makePlugin(badDir).fire("tool_result", {
				toolCallId: "doc",
				toolName: "read",
				content: [{ type: "text", text: raw }],
			});
			expect(fast).toBeUndefined();

			const directFail = admitToolOutput({
				rawText: raw,
				turnIndex: 1,
				callId: "doc",
				policy: resolveRuntimeConfig({}).ctx,
				occupancy: 0.5,
				spillDir: badDir,
			});
			expect(directFail.spilled).toBe(false);
			expect(directFail.spillFailed).toBe(true);
			expect(directFail.writtenHostPath).toBeNull();
			expect(directFail.text).toBe(raw);
			expect(directFail.ctxPtr).toBeNull();

			const slowPlan = planTurnBoundary({
				entries: [
					makeEntry("old", {
						role: "toolResult",
						toolCallId: "doc",
						toolName: "read",
						content: [{ type: "text", text: raw }],
					}),
					...Array.from({ length: 10 }, (_, i) =>
						makeEntry(`m${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				currentTok: 120_000,
				model: { contextWindow: 131_072 },
				message: { role: "assistant", content: [] },
				willContinue: true,
				spillDir: badDir,
			}).compactionPlan;
			expect(slowPlan.triggered).toBe(false);
			expect(slowPlan.edits).toEqual([]);
			expect(slowPlan.reclaimedTok).toBe(0);
			expect(slowPlan.skipReason).toBe("spill_failed");

			const noDir = admitToolOutput({
				rawText: raw,
				turnIndex: 1,
				callId: "no-dir",
				policy: resolveRuntimeConfig({}).ctx,
				occupancy: 0.5,
			});
			expect(noDir.spilled).toBe(false);
			expect(noDir.spillFailed).toBe(true);
			expect(noDir.text).toBe(raw);

			const simulated = admitToolOutput({
				rawText: raw,
				turnIndex: 1,
				callId: "sim",
				policy: resolveRuntimeConfig({}).ctx,
				occupancy: 0.5,
				skipDiskWrite: true,
			});
			expect(simulated.spilled).toBe(true);
			expect(simulated.writtenHostPath).toBeNull();
			expect(simulated.ctxPtr?.ptr).toBeTruthy();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#02 session isolation, normalized callId hashing, and non-reusable filenames", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg02-"));
		try {
			const send = (sessionId: string, callId: string, ch: string): string => {
				const res = makePlugin(dir, sessionId).fire("tool_result", {
					toolCallId: callId,
					toolName: "read",
					content: [{ type: "text", text: ch.repeat(70_000) }],
				}) as { content: Array<{ text: string }> };
				const hdr = JSON.parse(res.content[0]?.text.split("\n")[0] ?? "{}") as {
					ptr: string;
				};
				return hdr.ptr;
			};

			const pA = send("session-A", "doc", "A");
			const pB = send("session-B", "doc", "B");
			expect(pA).not.toBe(pB);
			expect(existsSync(pA)).toBe(true);
			expect(existsSync(pB)).toBe(true);
			expect(readFileSync(pA, "utf8")[0]).toBe("A");
			expect(readFileSync(pB, "utf8")[0]).toBe("B");

			const pColon = send("S", "a:b", "C");
			const pSlash = send("S", "a/b", "D");
			expect(pColon).not.toBe(pSlash);
			expect(readFileSync(pColon, "utf8")[0]).toBe("C");
			expect(readFileSync(pSlash, "utf8")[0]).toBe("D");

			const pRepeat1 = send("S", "same", "E");
			const pRepeat2 = send("S", "same", "F");
			expect(pRepeat1).not.toBe(pRepeat2);
			expect(readFileSync(pRepeat1, "utf8")[0]).toBe("E");
			expect(readFileSync(pRepeat2, "utf8")[0]).toBe("F");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#03 mixed text+image blocks preserve order, image bytes, and captions in fast and slow paths", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg03-"));
		try {
			const raw = "X".repeat(70_000);
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const mixedMsg = {
				role: "toolResult",
				toolCallId: "img1",
				toolName: "read",
				content: [
					{ type: "text", text: raw },
					img,
					{ type: "text", text: "caption" },
				],
			};

			const fast = makePlugin(dir).fire("tool_result", mixedMsg) as {
				content: Array<{
					type: string;
					text?: string;
					data?: string;
					mimeType?: string;
				}>;
			};
			expect(fast.content.map((b) => b.type)).toEqual([
				"text",
				"image",
				"text",
			]);
			expect(fast.content[1]?.data).toBe(PNG_1X1);
			expect(fast.content[1]?.mimeType).toBe("image/png");
			expect(fast.content[2]?.text).toBe("caption");

			const cp = planTurnBoundary({
				entries: [
					makeEntry("old", mixedMsg),
					...Array.from({ length: 10 }, (_, i) =>
						makeEntry(`m${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				currentTok: 120_000,
				model: { contextWindow: 131_072 },
				message: { role: "assistant", content: [] },
				willContinue: true,
				spillDir: dir,
			}).compactionPlan;
			const edit = cp.edits.find((e) => e.targetId === "old");
			expect(edit).toBeDefined();
			const blocks = edit?.replacement?.content ?? [];
			expect(blocks.map((b) => b.type)).toEqual(["text", "image", "text"]);
			expect(blocks[1]?.data).toBe(PNG_1X1);
			expect(blocks[2]?.text).toBe("caption");
			const ptr = cp.compactedPtrs[0];
			expect(ptr).toBeDefined();
			if (ptr) {
				expect(readFileSync(ptr, "utf8")).toBe(raw);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#04 causal telemetry pairs deltaTok with turn k-1 post-admission chars and invalidates on model_select/input/abort", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg04-"));
		try {
			const run = (secondLen: number): number => {
				const q = makePlugin(dir);
				for (const [input, len] of [
					[1000, 1000],
					[1420, secondLen],
				] as const) {
					const t: PiToolResultEventLike = {
						toolCallId: `t${input}`,
						toolName: "read",
						content: [{ type: "text", text: "x".repeat(len) }],
					};
					const changed = q.fire("tool_result", t) as
						| Partial<PiToolResultEventLike>
						| undefined;
					const endEvent: PiTurnEndEventLike = {
						outcome: "ok",
						message: {
							role: "assistant",
							content: [],
							usage: { input, output: 20 },
						},
						toolResults: [{ content: changed?.content ?? t.content }],
						continue: false,
						entries: [],
						context: { contextEntries: [] },
					};
					q.fire("turn_end", endEvent);
				}
				return q.state.telemetryState?.rhoHat ?? 0;
			};

			const rhoA = run(1000);
			const rhoB = run(2000);
			expect(rhoA).toBeCloseTo(0.4, 6);
			expect(rhoB).toBeCloseTo(0.4, 6);

			// Invalidation checks
			const q = makePlugin(dir);
			q.fire("turn_end", {
				outcome: "ok",
				message: {
					role: "assistant",
					content: [],
					usage: { input: 1000, output: 20 },
				},
				toolResults: [{ content: [{ type: "text", text: "x".repeat(1000) }] }],
				continue: false,
				entries: [],
				context: { contextEntries: [] },
			});
			expect(q.state.telemetryBaselineValid).toBe(true);
			q.fire("input", { type: "input", text: "user interjection" });
			expect(q.state.telemetryBaselineValid).toBe(false);
			expect(q.state.pendingDeltaChars).toBe(0);

			q.fire("turn_end", {
				outcome: "ok",
				message: {
					role: "assistant",
					content: [],
					usage: { input: 1000, output: 20 },
				},
				toolResults: [{ content: [{ type: "text", text: "x".repeat(1000) }] }],
				continue: false,
				entries: [],
				context: { contextEntries: [] },
			});
			expect(q.state.telemetryBaselineValid).toBe(true);
			q.fire("model_select", { model: { id: "other", contextWindow: 65_536 } });
			expect(q.state.telemetryBaselineValid).toBe(false);

			q.fire("turn_end", {
				outcome: "ok",
				message: {
					role: "assistant",
					content: [],
					usage: { input: 1000, output: 20 },
				},
				toolResults: [{ content: [{ type: "text", text: "x".repeat(1000) }] }],
				continue: false,
				entries: [],
				context: { contextEntries: [] },
			});
			q.fire("turn_end", {
				outcome: "aborted",
				message: { role: "assistant", content: [] },
				toolResults: [],
				continue: false,
				entries: [],
				context: { contextEntries: [] },
			});
			expect(q.state.telemetryBaselineValid).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#05 StateAnchor correlates toolCall/toolResult for files_written and verified vs mentioned URLs", () => {
		const entries: ProjectedEntryLike[] = [
			makeEntry("missing_req", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "write",
						id: "w_missing",
						arguments: { path: "missing.txt" },
					},
				],
			}),
			makeEntry("fail_req", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "write",
						id: "w_fail",
						arguments: { path: "never.txt" },
					},
				],
			}),
			makeEntry("fail_res", {
				role: "toolResult",
				toolCallId: "w_fail",
				toolName: "write",
				isError: true,
				content: [
					{ type: "text", text: "failed https://example.invalid/draft" },
				],
			}),
			makeEntry("retry_req", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "write",
						id: "w_ok",
						arguments: { path: "never.txt" },
					},
				],
			}),
			makeEntry("retry_res", {
				role: "toolResult",
				toolCallId: "w_ok",
				toolName: "write",
				isError: false,
				content: [
					{ type: "text", text: "wrote ok https://example.valid/draft" },
				],
			}),
			makeEntry("probe_req", {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						name: "bash",
						id: "p_ok",
						arguments: { command: "curl -fsSI https://example.valid/final" },
					},
				],
			}),
			makeEntry("probe_res", {
				role: "toolResult",
				toolCallId: "p_ok",
				toolName: "bash",
				isError: false,
				content: [
					{ type: "text", text: "HTTP/2 200 https://example.valid/final" },
				],
			}),
		];

		const failOnly = buildStateAnchor({
			entries: entries.slice(0, 3),
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: [],
		});
		expect(failOnly.files_written).toEqual([]);
		expect(failOnly.verified_addrs_urls).toEqual([]);
		expect(failOnly.mentioned_addrs_urls).toContain(
			"https://example.invalid/draft",
		);
		expect(failOnly.failed_cmds).toContain("write never.txt");

		const withRetry = buildStateAnchor({
			entries,
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: [],
		});
		expect(withRetry.files_written).toEqual(["never.txt"]);
		expect(withRetry.verified_addrs_urls).toEqual([
			"https://example.valid/final",
		]);
		expect(withRetry.mentioned_addrs_urls).toContain(
			"https://example.invalid/draft",
		);
		expect(withRetry.mentioned_addrs_urls).toContain(
			"https://example.valid/draft",
		);
	});

	test("#06 short context window (8192) scales minReclaimTok and triggers compaction", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg06-"));
		try {
			const entries: ProjectedEntryLike[] = [
				...Array.from({ length: 5 }, (_, i) =>
					makeEntry(`s${i}`, {
						role: "toolResult",
						toolCallId: `s${i}`,
						toolName: "read",
						content: [{ type: "text", text: "x".repeat(3200) }],
					}),
				),
				...Array.from({ length: 6 }, (_, i) =>
					makeEntry(`a${i}`, {
						role: "assistant",
						content: [{ type: "text", text: "ok" }],
					}),
				),
			];
			const plan = planTurnBoundary({
				epoch: 0,
				entries,
				currentTok: 7800,
				model: { contextWindow: 8192 },
				message: { role: "assistant", content: [] },
				willContinue: true,
				spillDir: dir,
			});
			expect(plan.band.minReclaimTok).toBeLessThan(plan.band.triggerTok);
			expect(plan.compactionPlan.reclaimableTok).toBeGreaterThanOrEqual(
				plan.band.minReclaimTok,
			);
			expect(plan.compactionPlan.triggered).toBe(true);
			expect(plan.compactionPlan.skipReason).toBe("none");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#07 StateAnchor strictly enforces serialized budget even with 2 huge paths", () => {
		const longPtrs = ["a", "b"].map(
			(x) => `/tmp/${"longsegment/".repeat(50)}${x}`,
		);
		const anchor = buildStateAnchor({
			entries: [],
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: longPtrs,
		});
		const maxChars = Math.floor(STATE_ANCHOR_MAX_TOK / 0.535);
		expect(JSON.stringify(anchor).length).toBeLessThanOrEqual(maxChars);
	});

	test("#08 watchdog distinguishes normal exit 124, backend timeout, silence kill, and caller abort", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg08-"));
		try {
			// (a) Explicit exit 124 passes through with no appended receipt
			const exitChunks: Buffer[] = [];
			const exitRes = await wrapBashOperations(
				{
					exec: async (_c, _d, opts) => {
						opts.onData(Buffer.from("normal output\n"));
						return { exitCode: 124 };
					},
				},
				{ spillDir: dir },
			).exec("exit 124", dir, { onData: (b) => exitChunks.push(b) });
			expect(exitRes.exitCode).toBe(124);
			expect(Buffer.concat(exitChunks).toString("utf8")).toBe(
				"normal output\n",
			);

			// (b) Backend timeout error emits hard_cap receipt
			const toChunks: Buffer[] = [];
			const toRes = await wrapBashOperations(
				{
					exec: async () => {
						throw new Error("timeout:1");
					},
				},
				{ spillDir: dir },
			).exec("slow", dir, { onData: (b) => toChunks.push(b) });
			expect(toRes.exitCode).toBe(124);
			const toReceipt = JSON.parse(toChunks.at(-1)?.toString() ?? "{}") as {
				timed_out: boolean;
				reason: string;
			};
			expect(toReceipt.timed_out).toBe(true);
			expect(toReceipt.reason).toBe("hard_cap");

			// (c) Watchdog silence termination emits silence receipt
			const silChunks: Buffer[] = [];
			const silRes = await wrapBashOperations(
				{
					exec: (_c, _d, opts) =>
						new Promise((_resolve, reject) => {
							opts.signal?.addEventListener(
								"abort",
								() => reject(new Error("aborted")),
								{ once: true },
							);
						}),
				},
				{
					spillDir: dir,
					tickIntervalMs: 15,
					policyOverride: {
						priorMeanMs: 10,
						priorStdMs: 10,
						minSigmaMs: 10,
						phiCrit: 1.0,
					},
				},
			).exec("hang", dir, { onData: (b) => silChunks.push(b) });
			expect(silRes.exitCode).toBe(124);
			const silReceipt = JSON.parse(silChunks.at(-1)?.toString() ?? "{}") as {
				timed_out: boolean;
				reason: string;
			};
			expect(silReceipt.timed_out).toBe(true);
			expect(silReceipt.reason).toBe("silence");

			// (d) Caller AbortSignal rethrows without emitting receipt
			const ac = new AbortController();
			const abortChunks: Buffer[] = [];
			const abortPromise = wrapBashOperations(
				{
					exec: (_c, _d, opts) =>
						new Promise((_resolve, reject) => {
							opts.signal?.addEventListener(
								"abort",
								() => reject(new Error("caller_cancelled")),
								{ once: true },
							);
						}),
				},
				{ spillDir: dir },
			).exec("cancel", dir, {
				signal: ac.signal,
				onData: (b) => abortChunks.push(b),
			});
			ac.abort();
			await expect(abortPromise).rejects.toThrow("caller_cancelled");
			expect(abortChunks).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#09 rolling tail preserves FINAL_MARKER past 2 MiB and caps invalid UTF-8 tail <= 2048 B", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg09-"));
		try {
			const marker = "FINAL_MARKER";
			const emitted: Buffer[] = [];
			await wrapBashOperations(
				{
					exec: async (_c, _d, opts) => {
						opts.onData(Buffer.alloc(MAX_WATCHDOG_CAPTURE_BYTES, 65));
						opts.onData(Buffer.from(marker));
						throw new Error("timeout:1");
					},
				},
				{ spillDir: dir },
			).exec("big", dir, { onData: (b) => emitted.push(b) });

			const receipt = JSON.parse(emitted.at(-1)?.toString() ?? "{}") as {
				tail: string;
				ptr: string;
				output_truncated: boolean;
				captured_bytes: number;
				total_bytes: number;
				truncated_head_bytes: number;
			};
			expect(receipt.tail).toContain(marker);
			expect(receipt.output_truncated).toBe(true);
			expect(receipt.captured_bytes).toBe(MAX_WATCHDOG_CAPTURE_BYTES);
			expect(receipt.total_bytes).toBe(
				MAX_WATCHDOG_CAPTURE_BYTES + marker.length,
			);
			expect(receipt.truncated_head_bytes).toBe(marker.length);
			expect(readFileSync(receipt.ptr, "utf8")).toContain(marker);

			const invalidReceipt = formatTimeoutReceipt({
				rawOutput: Buffer.alloc(PROGRAM_TIMEOUT_TAIL_BYTES, 0xff),
				elapsedMs: 1,
				spillDir: dir,
			});
			expect(
				Buffer.byteLength(invalidReceipt.tail, "utf8"),
			).toBeLessThanOrEqual(PROGRAM_TIMEOUT_TAIL_BYTES);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("#10 failFastPlugin inherits shellPath and shellCommandPrefix from getSettings() without double-prefixing user_bash", async () => {
		let bound = false;
		let seenShellPath: string | undefined;
		let seenCommand: string | undefined;
		let registered:
			| {
					execute: (
						id: string,
						args: { command: string },
					) => Promise<{ content: Array<{ text: string }> }>;
			  }
			| undefined;

		const handlers = new Map<
			string,
			(event: unknown, ctx: Record<string, unknown>) => unknown
		>();
		const api: PiFailFastApiLike = {
			on: (k, f) =>
				handlers.set(
					k,
					f as (event: unknown, ctx: Record<string, unknown>) => unknown,
				),
			registerFlag: () => {},
			getFlag: () => undefined,
			registerTool: (def) => {
				registered = def as typeof registered;
			},
			getSettings: () => {
				if (!bound) throw new Error("Extension runtime not initialized");
				return {
					shellPath: "/bin/sh",
					shellCommandPrefix: "printf 'prefix ' ",
				};
			},
		};

		const fakeOps: BashOperationsLike = {
			exec: async (cmd, _cwd, opts) => {
				seenCommand = cmd;
				opts.onData(Buffer.from(cmd));
				return { exitCode: 0 };
			},
		};

		await failFastPlugin(api, {
			piCodingAgent: {
				createLocalBashOperations: (options) => {
					seenShellPath = options?.shellPath;
					return fakeOps;
				},
				createBashToolDefinition: (_cwd, options) => ({
					execute: async (_id: string, args: { command: string }) => {
						const ctx = {
							command: options?.commandPrefix
								? `${options.commandPrefix}\n${args.command}`
								: args.command,
							cwd: ".",
							env: process.env,
						};
						const next = options?.spawnHook ? options.spawnHook(ctx) : ctx;
						let out = "";
						await options?.operations?.exec(next.command, next.cwd, {
							onData: (b) => {
								out += b.toString("utf8");
							},
						});
						return { content: [{ type: "text", text: out }] };
					},
				}),
			},
		});

		bound = true;
		expect(registered).toBeDefined();
		const res = await registered?.execute("c1", { command: "body" });
		expect(seenShellPath).toBe("/bin/sh");
		expect(seenCommand).toBe("printf 'prefix ' \nbody");
		expect(res?.content[0]?.text).toBe("printf 'prefix ' \nbody");

		const userBashHandler = handlers.get("user_bash");
		const userOps = userBashHandler?.({}, {}) as {
			operations: BashOperationsLike;
		};
		let userOut = "";
		await userOps.operations.exec("user_cmd", ".", {
			onData: (b) => {
				userOut += b.toString("utf8");
			},
		});
		expect(userOut).toBe("user_cmd");
	});

	test("#11 defaultBashSec applies without maxBashSec and short sessionDeadlineSec fires smoothly", async () => {
		let seenTimeout: number | undefined;
		await wrapBashOperations(
			{
				exec: async (_c, _d, opts) => {
					seenTimeout = opts.timeout;
					return { exitCode: 0 };
				},
			},
			{ hardCaps: { defaultBashSec: 7 } },
		).exec("sample", ".", { onData: () => {} });
		expect(seenTimeout).toBe(7);

		const cue = (sec: number, nowMs: number) =>
			evaluateNlWrapup({
				state: { phase: "ACTIVE", incidentRecoveries: 0 },
				message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
				nowMs,
				sessionStartMs: 0,
				sessionDeadlineSec: sec,
			}).triggered;
		expect(cue(60, 59_000)).toBe("deadline");
		expect(cue(90, 90_000)).toBe("deadline");
		expect(cue(91, 1_000)).toBe("none");
		expect(cue(91, 75_000)).toBe("deadline");
	});

	test("#12 cmdSigByCallId skips nested calls, deletes on image-only results, and bounds orphans <= 256", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reg12-"));
		try {
			const p = makePlugin(dir);
			for (let i = 0; i < 100; i += 1) {
				const call = {
					toolCallId: `r${i}`,
					parentToolCallId: "parent",
					toolName: "read",
					input: { path: "sample" },
				};
				p.fire("tool_call", call);
				p.fire("tool_result", {
					...call,
					content: [{ type: "text", text: "ok" }],
				});
			}
			expect(p.state.cmdSigByCallId.size).toBe(0);

			// Image-only result deletes stored cmdSig
			p.fire("tool_call", {
				toolCallId: "img-call",
				toolName: "read",
				input: { path: "shot.png" },
			});
			expect(p.state.cmdSigByCallId.size).toBe(1);
			p.fire("tool_result", {
				toolCallId: "img-call",
				toolName: "read",
				content: [{ type: "image", mimeType: "image/png", data: PNG_1X1 }],
			});
			expect(p.state.cmdSigByCallId.size).toBe(0);

			// Orphaned tool_calls without results stay bounded at 256
			for (let i = 0; i < 350; i += 1) {
				p.fire("tool_call", {
					toolCallId: `orphan_${i}`,
					toolName: "bash",
					input: { command: `cmd ${i}` },
				});
			}
			expect(p.state.cmdSigByCallId.size).toBe(256);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
