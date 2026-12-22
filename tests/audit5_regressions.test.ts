import { describe, expect, test } from "bun:test";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type AssistantContentBlockLike,
	admitMixedToolBlocks,
	B_CAP,
	computeDynamicBand,
	ctxSnrPlugin,
	failFastPlugin,
	formatCodemodeSummary,
	initTelemetryState,
	type PiExtensionApiLike,
	type PiFailFastApiLike,
	type PiFlagConfig,
	resolveRuntimeConfig,
	selectEpochActions,
} from "../src/index.ts";

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createPiRuntimeMock(
	initialFlags: Record<string, boolean | string> = {},
) {
	const flagDefs = new Map<string, PiFlagConfig>();
	const flagValues = new Map<string, boolean | string>(
		Object.entries(initialFlags),
	);
	const handlers = new Map<
		string,
		Array<(ev: unknown, ctx: unknown) => unknown>
	>();

	const api: PiExtensionApiLike & PiFailFastApiLike = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler as (ev: unknown, ctx: unknown) => unknown);
			handlers.set(event, list);
		},
		registerFlag: (name, options) => {
			flagDefs.set(name, options);
			if (!flagValues.has(name) && options.default !== undefined) {
				flagValues.set(name, options.default);
			}
		},
		getFlag: (name) => flagValues.get(name),
		registerTool: () => {},
		appendEntry: () => {},
	};

	const setFlagValue = (name: string, val: boolean | string) => {
		flagValues.set(name, val);
	};

	const emit = (
		event: string,
		payload: Record<string, unknown>,
		ctx: Record<string, unknown> = {},
	) => {
		const list = handlers.get(event) ?? [];
		let cur = { ...payload };
		let lastRes: unknown;
		for (const fn of list) {
			const res = fn(cur, ctx);
			if (res !== undefined) {
				lastRes = res;
				if (typeof res === "object" && res !== null) {
					cur = { ...cur, ...(res as Record<string, unknown>) };
				}
			}
		}
		return lastRes ?? cur;
	};

	return { api, emit, setFlagValue, flagValues };
}

describe("audit5 fixes (S1-S6)", () => {
	test("S1 & S2: ordinary script errors printing 'Script timed out' stay ordinary, while host-truncated fullOutputPath timeouts still emit receipts", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a5-s12-"));
		try {
			const mock = createPiRuntimeMock({
				"ctx-spill-dir": dir,
				"ff-max-codemode-ms": "60000",
			});
			const model = { contextWindow: 8192 };
			ctxSnrPlugin(mock.api, { model, spillDir: dir });
			await failFastPlugin(mock.api, { spillDir: dir });
			mock.emit("session_start", {}, { model });

			const calls = [
				{
					id: "local-1",
					name: "sample",
					args: "{}",
					status: "ok",
					durationMs: 2.3,
				},
			];

			const runTrial = (
				id: string,
				text: string,
				fullOutputPath?: string,
			): {
				hasReceipt: boolean;
				payloadBytes: number;
			} => {
				const input = {
					code: '// @options: {"timeout_ms":500}\nawait tools.sample({});',
				};
				mock.emit(
					"tool_call",
					{ toolName: "codemode", toolCallId: id, input },
					{ model },
				);
				const out = mock.emit(
					"tool_result",
					{
						toolName: "codemode",
						toolCallId: id,
						isError: true,
						input,
						details: {
							calls,
							...(fullOutputPath ? { fullOutputPath } : {}),
						},
						content: [{ type: "text", text }],
					},
					{ model },
				) as { content: Array<{ type: string; text?: string }> };
				const hasReceipt = out.content.some((p) =>
					p.text?.startsWith('{"domain":"program","timed_out":true'),
				);
				const wire = out.content.map((p) => p.text ?? "").join("\n");
				return {
					hasReceipt,
					payloadBytes: Buffer.byteLength(wire, "utf8"),
				};
			};

			// S1a: visible inline stdout mentioning "Script timed out" followed by ordinary Error
			const visible = runTrial(
				"visible",
				"Script timed out after 500 ms\n\nScript error:\nError: bad value\n\nTool calls made before the failure (they are not undone): sample",
			);
			expect(visible.hasReceipt).toBe(false);

			// S1b: spilled 14 KB stdout mentioning "Script timed out" followed by ordinary Error
			const printed = runTrial(
				"printed",
				`${"a".repeat(7000)}Script timed out after 500 ms${"b".repeat(7000)}\n\nScript error:\nError: bad value\n\nTool calls made before the failure (they are not undone): sample`,
			);
			expect(printed.hasReceipt).toBe(false);
			expect(printed.payloadBytes).toBeLessThanOrEqual(4096);

			// S2: host max_output_tokens=20 truncated inline text, while details.fullOutputPath holds authoritative timeout
			const fullHostPath = path.join(dir, "host-full-output.txt");
			const fullHostText = `${"a".repeat(4096)}\n\nScript error:\nScript timed out: Execution timed out after 500 ms\n\nTool calls made before the failure (they are not undone): sample (cancelled)`;
			writeFileSync(fullHostPath, fullHostText, "utf8");
			const truncatedInline = `${"a".repeat(40)}\n\n[... 4204 chars truncated ...]\n\nefore the failure (they are not undone): sample (cancelled)\n\n[Full output: ${fullHostPath} (read with offset/limit)]`;

			const cutTimeout = runTrial("cut", truncatedInline, fullHostPath);
			expect(cutTimeout.hasReceipt).toBe(true);
			expect(cutTimeout.payloadBytes).toBeLessThanOrEqual(4096);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S3: admitMixedToolBlocks keeps mixed text+image blocks within budget across both short and 380+-byte spillDir paths", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a5-s3-"));
		try {
			const model = { contextWindow: 8192 };
			const policy = resolveRuntimeConfig({ model }).ctx;
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const blocks = Array.from({ length: 15 }, (_, i) => [
				img,
				{ type: "text", text: `t${i}`.padEnd(220, "a") },
				{ type: "text", text: "x".repeat(7000) },
			]).flat();

			const textBytes = (bs: readonly { text?: unknown }[]) =>
				bs.reduce(
					(s, b) =>
						s +
						(typeof b.text === "string"
							? Buffer.byteLength(b.text, "utf8")
							: 0),
					0,
				);

			const shortRes = admitMixedToolBlocks({
				blocks,
				turnIndex: 1,
				callId: "mix",
				policy,
				occupancy: 0.9,
				spillDir: dir,
				displayDir: "/short-dir",
			});
			expect(shortRes.spilled).toBe(true);
			expect(textBytes(shortRes.blocks)).toBeLessThanOrEqual(4096);
			expect(
				shortRes.blocks.filter(
					(b) => typeof b.text === "string" && b.text.startsWith("t"),
				).length,
			).toBe(15);
			expect(shortRes.blocks.filter((b) => b.type === "image").length).toBe(15);

			// Ambient host spillDir without displayDir (stays within budget under any TMPDIR length)
			const ambientRes = admitMixedToolBlocks({
				blocks,
				turnIndex: 1,
				callId: "mix_ambient",
				policy,
				occupancy: 0.9,
				spillDir: dir,
			});
			expect(ambientRes.spilled).toBe(true);
			expect(textBytes(ambientRes.blocks)).toBeLessThanOrEqual(4096);
			expect(ambientRes.blocks.filter((b) => b.type === "image").length).toBe(
				15,
			);

			const longDir = `${dir}${"/directory".repeat(35)}`;
			const longRes = admitMixedToolBlocks({
				blocks,
				turnIndex: 1,
				callId: "mix_long",
				policy,
				occupancy: 0.9,
				spillDir: longDir,
				displayDir: `/work${"/directory".repeat(35)}`,
			});
			expect(longRes.spilled).toBe(true);
			expect(textBytes(longRes.blocks)).toBeLessThanOrEqual(4096);
			expect(
				longRes.blocks.filter(
					(b) => typeof b.text === "string" && b.text.startsWith("t"),
				).length,
			).toBe(14);
			expect(longRes.blocks.filter((b) => b.type === "image").length).toBe(15);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S4a, S4b & S5: co-budgets codemode body + summary within active window cap, obeys maxBytes=256 without orphan spills, and preserves lossless calls_ptr", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a5-s45-"));
		try {
			const calls = Array.from({ length: 301 }, (_, i) => ({
				id: `local-${i}`,
				name: "sample",
				args: JSON.stringify({ n: i }),
				status: i === 300 ? "cancelled" : "ok",
				durationMs: 1.4 + (i % 5) * 0.25,
				...(i % 10 === 0 ? { error: `warn-${i}` } : {}),
			}));

			// S4b: explicit maxBytes=256 with 48-char sessionId/callId obeys cap and cleans up unused calls_ptr
			const minDir = path.join(dir, "minimal");
			const minimal = formatCodemodeSummary({ calls }, 500, {
				spillDir: minDir,
				maxBytes: 256,
				sessionId: "q".repeat(48),
				callId: "q".repeat(48),
			});
			expect(minimal).not.toBeNull();
			expect(Buffer.byteLength(minimal ?? "", "utf8")).toBeLessThanOrEqual(256);
			const parsedMin = JSON.parse(minimal ?? "{}") as {
				completed_calls: unknown[];
				calls_ptr?: string;
			};
			expect(parsedMin.completed_calls.length).toBe(0);
			expect(parsedMin.calls_ptr).toBeUndefined();
			const leakedFiles = (() => {
				try {
					return readdirSync(path.join(minDir, "q".repeat(48)));
				} catch {
					return [];
				}
			})();
			expect(leakedFiles.length).toBe(0);

			// S4a & S5 on 8k window: 4,088 B unspilled body + 301 calls stays <= 4,096 B and preserves exact details.calls
			const mock = createPiRuntimeMock({
				"ctx-spill-dir": dir,
				"ff-max-codemode-ms": "60000",
			});
			const smallModel = { contextWindow: 8192 };
			ctxSnrPlugin(mock.api, { model: smallModel, spillDir: dir });
			await failFastPlugin(mock.api, { spillDir: dir });
			mock.emit("session_start", {}, { model: smallModel });

			const raw4088 = `${"a".repeat(3980)}\n\nScript error:\nScript timed out: Execution timed out after 1600 ms\n\nTool calls: 301`;
			expect(Buffer.byteLength(raw4088, "utf8")).toBeLessThanOrEqual(4096);
			const batchInput = {
				code: '// @options: {"timeout_ms":1600}\nfor(let i=0;i<301;i++) await tools.sample({});',
			};
			mock.emit(
				"tool_call",
				{ toolName: "codemode", toolCallId: "batch", input: batchInput },
				{ model: smallModel },
			);
			const batchOut = mock.emit(
				"tool_result",
				{
					toolName: "codemode",
					toolCallId: "batch",
					isError: true,
					input: batchInput,
					details: { calls },
					content: [{ type: "text", text: raw4088 }],
				},
				{ model: smallModel },
			) as { content: Array<{ type: string; text?: string }> };

			const wireSmall = batchOut.content.map((p) => p.text ?? "").join("\n");
			expect(Buffer.byteLength(wireSmall, "utf8")).toBeLessThanOrEqual(4096);
			const receiptPart = batchOut.content.find((p) =>
				p.text?.startsWith('{"domain":"program","timed_out":true'),
			);
			expect(receiptPart).toBeDefined();
			const receipt = JSON.parse(receiptPart?.text ?? "{}") as {
				calls_ptr?: string;
				total_calls?: number;
			};
			expect(receipt.total_calls).toBe(301);
			expect(receipt.calls_ptr).toBeTruthy();
			const savedCalls = JSON.parse(
				readFileSync(receipt.calls_ptr ?? "", "utf8"),
			);
			expect(JSON.stringify(savedCalls)).toBe(JSON.stringify(calls));

			// Switch to 2M window via model_select -> combined payload scales up to <= B_CAP (65,536 B)
			const largeModel = { contextWindow: 2_097_152 };
			mock.emit("model_select", { model: largeModel }, { model: largeModel });
			let seed = 17;
			const mixedCjk = Array.from({ length: 32_000 }, (_, i) => {
				seed = (Math.imul(1_664_525, seed) + 1_013_904_223) >>> 0;
				return i % 80 === 79
					? "\n"
					: String.fromCharCode(0x4e00 + (seed >>> 18));
			}).join("");
			const largeInput = {
				code: '// @options: {"timeout_ms":500}\nreturn 1;',
			};
			mock.emit(
				"tool_call",
				{ toolName: "codemode", toolCallId: "large", input: largeInput },
				{ model: largeModel },
			);
			const largeOut = mock.emit(
				"tool_result",
				{
					toolName: "codemode",
					toolCallId: "large",
					isError: true,
					input: largeInput,
					details: { calls },
					content: [
						{
							type: "text",
							text: `${mixedCjk}\nScript error:\nScript timed out: Execution timed out after 500 ms`,
						},
					],
				},
				{ model: largeModel },
			) as { content: Array<{ type: string; text?: string }> };
			const wireLarge = largeOut.content.map((p) => p.text ?? "").join("\n");
			expect(Buffer.byteLength(wireLarge, "utf8")).toBeLessThanOrEqual(B_CAP);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("S6: explicit false on ctx-force-prune-thinking via Pi SDK overrides initialConfig.forcePruneThinking=true", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a5-s6-"));
		try {
			const mock = createPiRuntimeMock();
			const sigModel = {
				contextWindow: 8192,
				compat: { requiresThinkingSignatures: true },
			};
			const state = ctxSnrPlugin(mock.api, {
				forcePruneThinking: true,
				spillDir: dir,
			});
			expect(state.config.forcePruneThinking).toBe(true);

			// Explicit SDK override before session_start
			mock.setFlagValue("ctx-force-prune-thinking", false);
			mock.emit("session_start", {}, { model: sigModel });
			expect(state.config.forcePruneThinking).toBe(false);

			const band = computeDynamicBand(
				initTelemetryState(),
				state.currentModel,
				state.config.pressure,
				state.config.forcePruneThinking,
			);
			expect(band.allowPruneThinking).toBe(false);

			const makeAssistant = (blocks: readonly AssistantContentBlockLike[]) => ({
				role: "assistant" as const,
				content: blocks,
			});
			const entries = [
				{
					sourceEntry: {
						id: "old",
						type: "message",
						message: makeAssistant([
							{
								type: "thinking",
								thinking: "A".repeat(4096),
								thinkingSignature: "sig",
							},
							{ type: "text", text: "ok" },
						]),
					},
					messages: [
						makeAssistant([
							{
								type: "thinking",
								thinking: "A".repeat(4096),
								thinkingSignature: "sig",
							},
							{ type: "text", text: "ok" },
						]),
					],
				},
				...Array.from({ length: 6 }, (_, i) => ({
					sourceEntry: {
						id: `next${i}`,
						type: "message",
						message: makeAssistant([{ type: "text", text: "ok" }]),
					},
					messages: [makeAssistant([{ type: "text", text: "ok" }])],
				})),
			];

			const res = selectEpochActions({
				entries,
				epoch: 0,
				band,
				reportedCtxTok: 7600,
			});
			expect(res.strippedThinkIds).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
