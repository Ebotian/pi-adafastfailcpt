import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { B_CAP, resolveRuntimeConfig } from "../src/core/config.ts";
import { verifyExistingSpillReadable } from "../src/core/spill.ts";
import { admitToolOutput } from "../src/engines/admission.ts";
import {
	buildStateAnchor,
	IMAGE_BLOCK_EST_TOK,
	type ProjectedEntryLike,
	planTurnBoundary,
	selectEpochActions,
} from "../src/engines/epoch.ts";
import {
	computeDynamicBand,
	initTelemetryState,
} from "../src/estimators/telemetry.ts";
import {
	ctxSnrPlugin,
	type PiExtensionContextLike,
} from "../src/extensions/ctx_snr_plugin.ts";
import {
	failFastPlugin,
	type PiFailFastApiLike,
} from "../src/extensions/fail_fast_plugin.ts";

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function makeEntry(
	id: string,
	message: ProjectedEntryLike["messages"][number],
): ProjectedEntryLike {
	return {
		sourceEntry: { id, type: "message", message },
		messages: [message],
	};
}

function makeCtxPlugin(spillDir: string) {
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
		sessionManager: { getSessionId: () => "audit3-sess" },
	};
	const fire = (k: string, e: unknown) => handlers.get(k)?.(e, ctx);
	fire("session_start", {});
	fire("turn_start", { turnIndex: 0 });
	return { state, fire };
}

describe("audit3 regressions (I-P)", () => {
	test("I: preserves appended codemode timeout summary when block 0 contains an existing CtxPtr", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-i-"));
		try {
			const model = { contextWindow: 8192 };
			const policy = resolveRuntimeConfig({ model }).ctx;
			const raw = `Script timed out\n${"x".repeat(70_000)}`;
			const admitted = admitToolOutput({
				rawText: raw,
				policy,
				spillDir: dir,
				turnIndex: 0,
				callId: "cd",
				occupancy: 0.9,
			});
			const summary = JSON.stringify({
				domain: "program",
				timed_out: true,
				script_timeout_ms: 1000,
				completed_calls: [{ id: "DONE_ABC", name: "read", status: "ok" }],
			});
			const msg = {
				role: "toolResult",
				toolCallId: "cd",
				toolName: "codemode",
				isError: true,
				content: [
					{ type: "text", text: admitted.text },
					{ type: "text", text: summary },
				],
			};
			const plan = planTurnBoundary({
				entries: [
					makeEntry("r0", msg),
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
			expect(plan.triggered).toBe(true);
			const edit = plan.edits.find((e) => e.targetId === "r0");
			expect(edit).toBeDefined();
			const blocks = edit?.replacement?.content ?? [];
			expect(blocks.length).toBe(2);
			expect(String(blocks[1]?.text ?? "")).toContain("DONE_ABC");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("J: reconciles claimed token savings exactly with estimateMsgTokens across multi-block text messages", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-j-"));
		try {
			const model = { contextWindow: 8192 };
			const measure = (ms: ProjectedEntryLike["messages"][number][]) =>
				selectEpochActions({
					entries: ms.map((m, i) => makeEntry(`v${i}`, m)),
					epoch: 0,
					band: computeDynamicBand(initTelemetryState(), {
						contextWindow: 131_072,
					}),
				}).currentTok;

			// Both pointer text and the state anchor include the displayed path.
			const runCase = (count: number, len: number, displayDir = "/j") => {
				const m = {
					role: "toolResult",
					toolCallId: "multi",
					toolName: "read",
					content: Array.from({ length: count }, () => ({
						type: "text",
						text: "T".repeat(len),
					})),
				};
				const plan = planTurnBoundary({
					entries: [
						makeEntry("r0", m),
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
					displayDir,
				}).compactionPlan;
				if (!plan.triggered) {
					return {
						triggered: false,
						claimed: plan.reclaimedTok,
						remeasured: 0,
					};
				}
				const edit = plan.edits.find((e) => e.targetId === "r0");
				const afterMsg = {
					role: "toolResult",
					content: edit?.replacement?.content ?? m.content,
				} as ProjectedEntryLike["messages"][number];
				const before = measure([m]);
				const after = measure([
					afterMsg,
					...(plan.stateAnchorEntry
						? [{ role: "custom", content: plan.stateAnchorEntry.content }]
						: []),
				]);
				return {
					triggered: true,
					claimed: plan.reclaimedTok,
					remeasured: before - after,
				};
			};

			const regular = runCase(60, 50);
			expect(regular.triggered).toBe(true);
			expect(regular.claimed).toBe(regular.remeasured);
			expect(regular.remeasured).toBeGreaterThanOrEqual(918);

			const shortPath = runCase(53, 50);
			expect(shortPath.triggered).toBe(true);
			expect(shortPath.claimed).toBe(shortPath.remeasured);
			expect(shortPath.remeasured).toBeGreaterThanOrEqual(918);

			const nearMin = runCase(
				53,
				50,
				"/fixtures/audit3/long-display-directory-for-token-cost",
			);
			expect(nearMin.triggered).toBe(false);
			expect(nearMin.claimed).toBe(0);
			expect(nearMin.remeasured).toBe(0);

			const empty = runCase(3500, 0);
			expect(empty.triggered).toBe(false);
			expect(empty.claimed).toBe(0);
			expect(empty.remeasured).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("K: preserves image-adjacent short caption between image and huge text across fast and slow paths", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-k-"));
		try {
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const caption = "caption-unique";
			const raw = "x".repeat(70_000);
			const msg = {
				role: "toolResult",
				toolCallId: "mix",
				toolName: "read",
				content: [
					img,
					{ type: "text", text: caption },
					{ type: "text", text: raw },
				],
			};
			const fastRes = makeCtxPlugin(dir).fire("tool_result", msg) as {
				content: Array<{ type: string; text?: string; data?: string }>;
			};
			expect(fastRes.content.map((b) => b.type)).toEqual([
				"image",
				"text",
				"text",
			]);
			expect(fastRes.content[1]?.text).toBe(caption);
			expect(
				fastRes.content.reduce(
					(s, b) => s + Buffer.byteLength(b.text ?? "", "utf8"),
					0,
				),
			).toBeLessThanOrEqual(B_CAP);

			const fastMsg = { ...msg, content: fastRes.content };
			const plan = planTurnBoundary({
				entries: [
					makeEntry("r0", fastMsg),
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
				spillDir: dir,
			}).compactionPlan;
			expect(plan.triggered).toBe(true);
			const edit = plan.edits.find((e) => e.targetId === "r0");
			const slowBlocks = edit?.replacement?.content ?? [];
			expect(slowBlocks.map((b) => b.type)).toEqual(["image", "text", "text"]);
			expect(slowBlocks[0]?.data).toBe(PNG_1X1);
			expect(slowBlocks[1]?.text).toBe(caption);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("L: resolves relative and absolute spillDir identically without doubling", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-l-"));
		try {
			const rel = path.relative(process.cwd(), dir);
			const model = { contextWindow: 8192 };
			const policy = resolveRuntimeConfig({ model }).ctx;
			const raw = "x".repeat(70_000);
			const relative = admitToolOutput({
				rawText: raw,
				policy,
				spillDir: rel,
				turnIndex: 0,
				callId: "sample",
				occupancy: 0.9,
			});
			expect(relative.ctxPtr).not.toBeNull();
			expect(relative.writtenHostPath).not.toBeNull();
			if (relative.writtenHostPath) {
				expect(path.isAbsolute(relative.writtenHostPath)).toBe(true);
				expect(readFileSync(relative.writtenHostPath, "utf8")).toBe(raw);
			}
			if (relative.ctxPtr) {
				expect(
					verifyExistingSpillReadable(relative.ctxPtr, { spillDir: rel }),
				).toBe(true);
			}
			const rp = planTurnBoundary({
				entries: [
					makeEntry("r0", {
						role: "toolResult",
						toolCallId: "sample",
						toolName: "read",
						content: [{ type: "text", text: relative.text }],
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
				spillDir: rel,
			}).compactionPlan;
			expect(rp.edits.length).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("M: excludes stale deleted spill files from StateAnchor.compacted_ptrs", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-m-"));
		try {
			const model = { contextWindow: 8192 };
			const policy = resolveRuntimeConfig({ model }).ctx;
			const a = admitToolOutput({
				rawText: "x".repeat(70_000),
				policy,
				spillDir: dir,
				turnIndex: 0,
				callId: "stale",
				occupancy: 0.9,
			});
			if (a.writtenHostPath) rmSync(a.writtenHostPath);

			const plan = planTurnBoundary({
				entries: [
					makeEntry("r0", {
						role: "toolResult",
						toolCallId: "stale",
						toolName: "read",
						content: [{ type: "text", text: a.text }],
					}),
					makeEntry("r1", {
						role: "toolResult",
						toolCallId: "good",
						toolName: "read",
						content: [{ type: "text", text: "g".repeat(4000) }],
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

			expect(plan.edits.map((e) => e.targetId)).toEqual(["r1"]);
			expect(plan.compactedPtrs).not.toContain(a.ctxPtr?.ptr ?? "");
			expect(plan.stateAnchor?.compacted_ptrs ?? []).not.toContain(
				a.ctxPtr?.ptr ?? "",
			);
			for (const p of plan.stateAnchor?.compacted_ptrs ?? []) {
				expect(existsSync(p)).toBe(true);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("N: rejects printf literals and unvisited body links from verified_addrs_urls", () => {
		const build = (name: string, args: Record<string, unknown>, text: string) =>
			buildStateAnchor({
				entries: [
					makeEntry("c", {
						role: "assistant",
						content: [{ type: "toolCall", id: "id", name, arguments: args }],
					}),
					makeEntry("r", {
						role: "toolResult",
						toolCallId: "id",
						toolName: name,
						isError: false,
						content: [{ type: "text", text }],
					}),
				],
				compactedPtrs: [],
				epoch: 1,
				rhoHat: 0.42,
			});

		const printed = build(
			"bash",
			{ command: "printf '%s' 'http://example.invalid/draft' 0xdeadbeef" },
			"http://example.invalid/draft 0xdeadbeef",
		);
		expect(printed.verified_addrs_urls).toEqual([]);
		expect(printed.mentioned_addrs_urls).toContain(
			"http://example.invalid/draft",
		);

		const fetched = build(
			"web_fetch",
			{ url: "https://example.invalid/page" },
			"Visited https://example.invalid/page\nFurther reading: https://other.invalid/draft",
		);
		expect(fetched.verified_addrs_urls).toEqual([
			"https://example.invalid/page",
		]);
		expect(fetched.verified_addrs_urls).not.toContain(
			"https://other.invalid/draft",
		);
		expect(fetched.mentioned_addrs_urls).toContain(
			"https://other.invalid/draft",
		);

		const curled = build(
			"bash",
			{ command: "curl -fsSI https://example.valid/final" },
			"HTTP/2 200 https://example.valid/final",
		);
		expect(curled.verified_addrs_urls).toEqual(["https://example.valid/final"]);
	});

	test("O: reports per-call codemode timeout_ms in script_timeout_ms summary", async () => {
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
			registerTool: () => {},
		};
		await failFastPlugin(api, { hardCaps: { maxCodemodeMs: 60_000 } });

		const tc = {
			toolName: "codemode",
			toolCallId: "cd1",
			input: { code: '// @options: {"timeout_ms":1000}\nreturn 1;' },
		};
		handlers.get("tool_call")?.(tc, {});
		const tr = handlers.get("tool_result")?.(
			{
				toolName: "codemode",
				toolCallId: "cd1",
				isError: true,
				input: tc.input,
				details: { calls: [{ id: "c1", name: "read", status: "ok" }] },
				content: [{ type: "text", text: "Script timed out" }],
			},
			{},
		) as { content: Array<{ text: string }> };
		const parsed = JSON.parse(tr.content.at(-1)?.text ?? "{}") as {
			script_timeout_ms: number;
		};
		expect(parsed.script_timeout_ms).toBe(1000);

		// Omitted timeout uses maxCodemodeMs
		const tc2 = {
			toolName: "codemode",
			toolCallId: "cd2",
			input: { code: "return 1;" },
		};
		handlers.get("tool_call")?.(tc2, {});
		const tr2 = handlers.get("tool_result")?.(
			{
				toolName: "codemode",
				toolCallId: "cd2",
				isError: true,
				input: tc2.input,
				details: { calls: [{ id: "c2", name: "read", status: "ok" }] },
				content: [{ type: "text", text: "Script timed out" }],
			},
			{},
		) as { content: Array<{ text: string }> };
		const parsed2 = JSON.parse(tr2.content.at(-1)?.text ?? "{}") as {
			script_timeout_ms: number;
		};
		expect(parsed2.script_timeout_ms).toBe(60_000);
	});

	test("P: accounts for image tokens independently and skips EWMA density update on image turns", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a3-p-"));
		try {
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const runTrial = (images: (typeof img)[]) => {
				const p = makeCtxPlugin(dir);
				const emit = (input: number, toolResults: unknown[]) =>
					p.fire("turn_end", {
						outcome: "ok",
						message: {
							role: "assistant",
							usage: { input, output: 20 },
							content: [],
						},
						toolResults,
						entries: [],
						continue: false,
						context: { contextEntries: [] },
					});
				emit(1000, [
					{
						role: "toolResult",
						toolCallId: "t",
						toolName: "read",
						content: [{ type: "text", text: "t".repeat(2000) }, ...images],
					},
				]);
				p.fire("turn_start", { turnIndex: 1 });
				emit(1020 + (images.length > 0 ? 1943 : 572), []);
				return p.state.telemetryState?.rhoSamples ?? 0;
			};

			expect(runTrial([])).toBe(1);
			expect(runTrial([img])).toBe(0);

			const textTok = selectEpochActions({
				entries: [
					makeEntry("t", {
						role: "toolResult",
						content: [{ type: "text", text: "a".repeat(2000) }],
					}),
				],
				epoch: 0,
				band: computeDynamicBand(initTelemetryState(), {
					contextWindow: 131_072,
				}),
			}).currentTok;
			const mixedTok = selectEpochActions({
				entries: [
					makeEntry("t", {
						role: "toolResult",
						content: [{ type: "text", text: "a".repeat(2000) }, img],
					}),
				],
				epoch: 0,
				band: computeDynamicBand(initTelemetryState(), {
					contextWindow: 131_072,
				}),
			}).currentTok;
			expect(mixedTok - textTok).toBe(IMAGE_BLOCK_EST_TOK);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
