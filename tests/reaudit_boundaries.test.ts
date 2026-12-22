import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { B_CAP, resolveRuntimeConfig } from "../src/core/config.ts";
import { computeGzRatio } from "../src/core/entropy.ts";
import {
	fitCtxPtrHeader,
	verifyExistingSpillReadable,
} from "../src/core/spill.ts";
import {
	admitMixedToolBlocks,
	admitToolOutput,
} from "../src/engines/admission.ts";
import {
	buildStateAnchor,
	type ProjectedEntryLike,
	planTurnBoundary,
	selectEpochActions,
} from "../src/engines/epoch.ts";
import {
	type BashOperationsLike,
	wrapBashOperations,
} from "../src/engines/watchdog.ts";
import {
	computeDynamicBand,
	initTelemetryState,
} from "../src/estimators/telemetry.ts";
import {
	ctxSnrPlugin,
	type PiExtensionContextLike,
} from "../src/extensions/ctx_snr_plugin.ts";

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makePlugin(spillDir: string, sessionId = "sess-reaudit") {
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
	const fire = (k: string, e: unknown) => handlers.get(k)?.(e, ctx);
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

describe("re-audit boundary fixes (A-H)", () => {
	test("A: preserves fractional timeouts and rejects invalid timeout while honoring default/max caps", async () => {
		const seen: Array<number | undefined> = [];
		const inspector = wrapBashOperations({
			exec: async (_cmd, _cwd, opts) => {
				seen.push(opts.timeout);
				return { exitCode: 0 };
			},
		});
		for (const t of [0.05, 1.9, 0, undefined]) {
			await inspector.exec("true", ".", {
				onData: () => {},
				...(t !== undefined ? { timeout: t } : {}),
			});
		}
		expect(seen).toEqual([0.05, 1.9, 0, undefined]);

		// With defaultBashSec and maxBashSec
		const cappedSeen: Array<number | undefined> = [];
		const capped = wrapBashOperations(
			{
				exec: async (_cmd, _cwd, opts) => {
					cappedSeen.push(opts.timeout);
					return { exitCode: 0 };
				},
			},
			{ hardCaps: { defaultBashSec: 7, maxBashSec: 10 } },
		);
		await capped.exec("true", ".", { onData: () => {} });
		await capped.exec("true", ".", { onData: () => {}, timeout: 0.05 });
		await capped.exec("true", ".", { onData: () => {}, timeout: 30 });
		await capped.exec("true", ".", { onData: () => {}, timeout: 0 });
		expect(cappedSeen).toEqual([7, 0.05, 10, 0]);

		// Integration: real subprocess sleep 0.25 with timeout 0.05 terminates with exitCode 124
		const realOps: BashOperationsLike = {
			exec: (command, cwd, { onData, timeout }) =>
				new Promise((resolve, reject) => {
					if (
						timeout !== undefined &&
						(!Number.isFinite(timeout) || timeout <= 0)
					) {
						reject(
							new Error("Invalid timeout: must be a finite number of seconds"),
						);
						return;
					}
					const child = spawn("bash", ["-c", command], { cwd });
					let timer: ReturnType<typeof setTimeout> | undefined;
					if (timeout !== undefined) {
						timer = setTimeout(() => {
							child.kill("SIGKILL");
							reject(new Error(`timeout:${timeout}`));
						}, timeout * 1000);
					}
					child.stdout?.on("data", (d: Buffer) => onData(d));
					child.on("close", (code) => {
						if (timer) clearTimeout(timer);
						resolve({ exitCode: code ?? 0 });
					});
				}),
		};
		const wrappedReal = wrapBashOperations(realOps, { spillDir: os.tmpdir() });
		const res = await wrappedReal.exec("sleep 0.25", ".", {
			onData: () => {},
			timeout: 0.05,
		});
		expect(res.exitCode).toBe(124);
		await expect(
			wrappedReal.exec("true", ".", { onData: () => {}, timeout: 0 }),
		).rejects.toThrow("Invalid timeout");
	});

	test("B: enforces whole-message text budget across mixed text+image blocks", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-b-"));
		try {
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const twentyTexts = Array.from({ length: 20 }, (_, i) => ({
				type: "text",
				text: String(i % 10).repeat(4000),
			}));
			const p = makePlugin(dir);
			const res = p.fire("tool_result", {
				toolCallId: "m1",
				toolName: "read",
				content: [...twentyTexts, img],
			}) as { content: Array<{ type: string; text?: string; data?: string }> };
			expect(res).toBeDefined();
			const totalBytes = res.content.reduce(
				(s, b) => s + Buffer.byteLength(b.text ?? "", "utf8"),
				0,
			);
			expect(totalBytes).toBeLessThanOrEqual(B_CAP);
			expect(res.content.at(-1)?.type).toBe("image");
			expect(res.content.at(-1)?.data).toBe(PNG_1X1);

			// Interleaved [text(4000), image] x 20
			const interleaved = twentyTexts.flatMap((t) => [t, img]);
			const res2 = admitMixedToolBlocks({
				blocks: interleaved,
				turnIndex: 0,
				callId: "m2",
				policy: resolveRuntimeConfig({ model: { contextWindow: 8192 } }).ctx,
				occupancy: 0.9,
				spillDir: dir,
			});
			expect(res2.spilled).toBe(true);
			const totalBytes2 = res2.blocks.reduce(
				(s, b) =>
					s +
					(typeof b.text === "string" ? Buffer.byteLength(b.text, "utf8") : 0),
				0,
			);
			expect(totalBytes2).toBeLessThanOrEqual(res2.budgetBytes);
			expect(res2.blocks.filter((b) => b.type === "image").length).toBe(20);
			const firstLine = String(res2.blocks[0]?.text ?? "").split("\n")[0] ?? "";
			expect(() => JSON.parse(firstLine)).not.toThrow();

			// Preserves short caption verbatim
			const withCaption = admitMixedToolBlocks({
				blocks: [
					{ type: "text", text: "X".repeat(70_000) },
					img,
					{ type: "text", text: "caption" },
				],
				turnIndex: 0,
				callId: "m3",
				policy: resolveRuntimeConfig({ model: { contextWindow: 8192 } }).ctx,
				occupancy: 0.9,
				spillDir: dir,
			});
			expect(withCaption.blocks.map((b) => b.type)).toEqual([
				"text",
				"image",
				"text",
			]);
			expect(withCaption.blocks[2]?.text).toBe("caption");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("C: refuses to tombstone inline slices when existing spill file is unreadable or deleted", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-c-"));
		try {
			const model = { contextWindow: 8192 };
			const policy = resolveRuntimeConfig({ model }).ctx;
			const a = admitToolOutput({
				rawText: "a".repeat(70_000),
				policy,
				spillDir: dir,
				turnIndex: 0,
				callId: "sample",
				occupancy: 0.9,
			});
			expect(a.writtenHostPath).not.toBeNull();
			if (a.writtenHostPath) rmSync(a.writtenHostPath);

			const single = planTurnBoundary({
				entries: [
					makeEntry("r0", {
						role: "toolResult",
						toolCallId: "sample",
						toolName: "read",
						content: [{ type: "text", text: a.text }],
					}),
					...Array.from({ length: 6 }, (_, i) =>
						makeEntry(`a${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				model,
				message: { role: "assistant", content: [] },
				currentTok: 7600,
				willContinue: true,
				spillDir: dir,
			}).compactionPlan;
			expect(single.edits.length).toBe(0);
			expect(single.reclaimedTok).toBe(0);

			// Mixed block variant
			const mixed = planTurnBoundary({
				entries: [
					makeEntry("r0", {
						role: "toolResult",
						toolCallId: "sample",
						toolName: "read",
						content: [
							{ type: "text", text: a.text },
							{ type: "image", mimeType: "image/png", data: PNG_1X1 },
						],
					}),
					...Array.from({ length: 6 }, (_, i) =>
						makeEntry(`a${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				model,
				message: { role: "assistant", content: [] },
				currentTok: 7600,
				willContinue: true,
				spillDir: dir,
			}).compactionPlan;
			expect(mixed.edits.length).toBe(0);
			expect(mixed.reclaimedTok).toBe(0);

			// displayDir without matching spillDir fails closed
			expect(
				verifyExistingSpillReadable(
					{
						ctx_ptr: true,
						ptr: "/container/out/t0_x.log",
						bytes: 100,
						est_tok: 40,
						gz_ratio: 0.2,
						uniq_line_ratio: 0.2,
						entropy: 0.2,
						exit_code: 0,
						cmd_sig: "",
						anchors: [],
						restore: "",
					},
					{ displayDir: "/container/out" },
				),
			).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("D: rejects net-expansion compaction epochs and rolls back created spill files", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-d-"));
		try {
			const urls = Array.from(
				{ length: 5 },
				(_, i) => `https://x.invalid/${i}${"a".repeat(99)}`,
			).join("\n");
			const longDir = path.join(dir, ...Array(4).fill("d".repeat(98)));
			const text = `${urls}\n${"a".repeat(1450 - urls.length - 1)}`;

			const makeMsgs = (n: number) =>
				Array.from({ length: n }, (_, i) => ({
					role: "toolResult",
					toolCallId: `t${i}`,
					toolName: "read",
					content: [{ type: "text", text }],
				}));

			const small = makeMsgs(3);
			const cSmall = planTurnBoundary({
				entries: [
					...small.map((m, i) => makeEntry(`r${i}`, m)),
					...Array.from({ length: 6 }, (_, i) =>
						makeEntry(`a${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				model: { contextWindow: 8192 },
				message: { role: "assistant", content: [] },
				currentTok: 7600,
				willContinue: true,
				spillDir: longDir,
			}).compactionPlan;
			expect(cSmall.triggered).toBe(false);
			expect(cSmall.edits).toEqual([]);
			expect(cSmall.reclaimedTok).toBe(0);
			expect(existsSync(longDir) ? readdirSync(longDir).length : 0).toBe(0);

			const big = makeMsgs(30);
			const cBig = selectEpochActions({
				entries: [
					...big.map((m, i) => makeEntry(`r${i}`, m)),
					...Array.from({ length: 6 }, (_, i) =>
						makeEntry(`a${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
				],
				epoch: 0,
				band: computeDynamicBand(initTelemetryState(), {
					contextWindow: 131_072,
				}),
				reportedCtxTok: 120_000,
				spillDir: longDir,
			});
			expect(cBig.triggered).toBe(false);
			expect(cBig.reclaimedTok).toBe(0);
			expect(existsSync(longDir) ? readdirSync(longDir).length : 0).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("E: skips telemetry learning on mid-turn steer, between-turn input, other drafts, and external shrink", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-e-"));
		try {
			const first = "x".repeat(1000);
			const runVariant = (variant: "mid" | "between" | "draft" | "shrink") => {
				const q = makePlugin(dir);
				const end = (input: number, entries: unknown[] = [], ctxCount = 2) =>
					q.fire("turn_end", {
						outcome: "ok",
						message: {
							role: "assistant",
							content: [],
							usage: { input, output: 20 },
						},
						toolResults: [
							{
								role: "toolResult",
								toolCallId: `t${input}`,
								toolName: "read",
								content: [{ type: "text", text: first }],
							},
						],
						continue: false,
						entries,
						context: {
							contextEntries: Array.from({ length: ctxCount }, (_, i) =>
								makeEntry(`c${i}`, {
									role: "assistant",
									content: [{ type: "text", text: "ok" }],
								}),
							),
						},
					});

				q.fire("turn_start", { turnIndex: 1 });
				if (variant === "mid") {
					q.fire("input", {
						text: "additional request",
						streamingBehavior: "steer",
					});
				}
				const draft = {
					type: "custom_message",
					customType: "other-extension",
					content: "extra".repeat(200),
					display: false,
				};
				end(
					1000,
					variant === "draft" ? [draft] : [],
					variant === "shrink" ? 5 : 2,
				);
				if (variant === "between") {
					q.fire("input", {
						text: "additional request",
						streamingBehavior: "steer",
					});
				}
				q.fire("turn_start", { turnIndex: 2 });
				end(1820, [], variant === "shrink" ? 2 : 2);
				return q.state.telemetryState?.rhoSamples ?? 0;
			};

			expect(runVariant("mid")).toBe(0);
			expect(runVariant("between")).toBe(0);
			expect(runVariant("draft")).toBe(0);
			expect(runVariant("shrink")).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("F: separates unverified read/write URLs from probed URLs and preserves full write path", () => {
		const longFile = `docs/${"a".repeat(80)}.txt`;
		const anchor = buildStateAnchor({
			entries: [
				makeEntry("a1", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "read",
							id: "r",
							arguments: { path: "draft.md" },
						},
					],
				}),
				makeEntry("t1", {
					role: "toolResult",
					toolCallId: "r",
					toolName: "read",
					isError: false,
					content: [
						{
							type: "text",
							text: "Draft only: https://example.invalid/future 0xdeadbeef",
						},
					],
				}),
				makeEntry("a2", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "write",
							id: "w",
							arguments: { path: longFile },
						},
					],
				}),
				makeEntry("t2", {
					role: "toolResult",
					toolCallId: "w",
					toolName: "write",
					isError: false,
					content: [{ type: "text", text: "ok" }],
				}),
				makeEntry("a3", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							name: "bash",
							id: "b",
							arguments: { command: "curl -fsSI https://example.org/ok" },
						},
					],
				}),
				makeEntry("t3", {
					role: "toolResult",
					toolCallId: "b",
					toolName: "bash",
					isError: false,
					content: [
						{ type: "text", text: "HTTP/2 200 https://example.org/ok" },
					],
				}),
			],
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: [],
		});
		expect(anchor.files_written).toContain(longFile);
		expect(anchor.verified_addrs_urls).not.toContain(
			"https://example.invalid/future",
		);
		expect(anchor.verified_addrs_urls).not.toContain("0xdeadbeef");
		expect(anchor.verified_addrs_urls).toContain("https://example.org/ok");
		expect(anchor.mentioned_addrs_urls).toContain(
			"https://example.invalid/future",
		);
	});

	test("G: folds 150,000 low-entropy lines without stack overflow", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-g-"));
		try {
			const textLines = Array.from(
				{ length: 150_000 },
				(_, i) => `value ${i}`,
			).join("\n");
			expect(computeGzRatio(textLines)).toBeLessThan(0.25);
			const res = admitToolOutput({
				rawText: textLines,
				policy: resolveRuntimeConfig({ model: { contextWindow: 8192 } }).ctx,
				spillDir: dir,
				turnIndex: 0,
				callId: "many-lines",
				occupancy: 0.9,
			});
			expect(res.spilled).toBe(true);
			expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(65_536);
			expect(res.writtenHostPath).not.toBeNull();
			if (res.writtenHostPath) {
				expect(readFileSync(res.writtenHostPath, "utf8")).toBe(textLines);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("H: fits multibyte CJK URL header inside budget without breaking line-1 JSON", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-reaudit-h-"));
		try {
			const urlLines = Array.from(
				{ length: 12 },
				(_, i) => `https://x.invalid/${i}${"界".repeat(99)}`,
			).join("\n");
			const raw = `${urlLines}\n${"a".repeat(70_000)}`;
			const u = admitToolOutput({
				rawText: raw,
				policy: resolveRuntimeConfig({ model: { contextWindow: 8192 } }).ctx,
				spillDir: dir,
				turnIndex: 0,
				callId: "hdr-test",
				occupancy: 0.9,
			});
			expect(u.spilled).toBe(true);
			expect(Buffer.byteLength(u.text, "utf8")).toBeLessThanOrEqual(
				u.budgetBytes,
			);
			const firstLine = u.text.split("\n")[0] ?? "";
			const parsed = JSON.parse(firstLine) as { ptr?: string };
			expect(parsed.ptr).toBeTruthy();
			expect(u.writtenHostPath).not.toBeNull();
			if (u.writtenHostPath) {
				expect(readFileSync(u.writtenHostPath, "utf8")).toBe(raw);
			}

			// Impossible budget returns null
			expect(
				fitCtxPtrHeader(
					{
						ctx_ptr: true,
						ptr: `/very/long/${"path/".repeat(50)}file.log`,
						bytes: 100,
						est_tok: 40,
						gz_ratio: 0.2,
						uniq_line_ratio: 0.2,
						entropy: 0.2,
						exit_code: 0,
						cmd_sig: "cmd",
						anchors: ["https://example.invalid/a"],
						restore: "rg -n a b",
					},
					64,
				),
			).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
