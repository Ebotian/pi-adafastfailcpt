import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { B_CAP, resolveRuntimeConfig } from "../src/core/config.ts";
import { admitMixedToolBlocks } from "../src/engines/admission.ts";
import {
	type AssistantContentBlockLike,
	buildStateAnchor,
	type ProjectedEntryLike,
} from "../src/engines/epoch.ts";
import {
	ctxSnrPlugin,
	type PiExtensionContextLike,
	type PiFlagConfig,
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

function createPiFlagMock(
	explicitFlags: Record<string, boolean | string> = {},
) {
	const values = new Map<string, boolean | string | undefined>(
		Object.entries(explicitFlags),
	);
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx: PiExtensionContextLike) => unknown>
	>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const api: PiFailFastApiLike & {
		registerFlag: (name: string, options: PiFlagConfig) => void;
	} = {
		on: (event, fn) => {
			const list = handlers.get(event) ?? [];
			list.push(fn as (event: unknown, ctx: PiExtensionContextLike) => unknown);
			handlers.set(event, list);
		},
		registerFlag: (name, options) => {
			// Mimic Pi's loader.js: registered defaults are returned by getFlag unless overridden.
			if (!values.has(name) && options.default !== undefined) {
				values.set(name, options.default);
			}
		},
		getFlag: (name) => values.get(name),
		registerTool: () => {},
		appendEntry: (customType, data) => {
			entries.push({ customType, data });
		},
	};
	const emit = (
		event: string,
		payload: unknown,
		ctx: PiExtensionContextLike = {},
	) => {
		let cur: unknown = payload;
		for (const fn of handlers.get(event) ?? []) {
			const res = fn(cur, ctx);
			if (res && typeof res === "object") {
				cur = { ...(cur as Record<string, unknown>), ...res };
			}
		}
		return cur;
	};
	return { api, emit, entries };
}

describe("audit4 fixes (R1a-R6)", () => {
	test("R1a & R1b: detects timeout at any position (including spilled text) and bounds 1000-call summary under B_CAP", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a4-r1-"));
		try {
			const mock = createPiFlagMock({
				"ctx-spill-dir": dir,
				"ff-max-codemode-ms": "60000",
			});
			ctxSnrPlugin(mock.api, { model: { contextWindow: 8192 }, spillDir: dir });
			await failFastPlugin(mock.api, { spillDir: dir });
			mock.emit("session_start", {}, { model: { contextWindow: 8192 } });

			const timeoutText = "Script timed out after 1000 ms";
			const large = "z".repeat(35_000);
			const runCase = (text: string, callCount: number) => {
				const calls = Array.from({ length: callCount }, (_, i) => ({
					id: `read-task-${i}`,
					name: "read",
					status: "ok",
					durationMs: 10,
				}));
				const input = { code: '// @options: {"timeout_ms":1000}\nreturn 1;' };
				mock.emit("tool_call", {
					toolName: "codemode",
					toolCallId: `cd_${callCount}_${text.length}`,
					input,
				});
				return mock.emit(
					"tool_result",
					{
						toolName: "codemode",
						toolCallId: `cd_${callCount}_${text.length}`,
						isError: true,
						input,
						details: { calls },
						content: [{ type: "text", text }],
					},
					{ model: { contextWindow: 8192 } },
				) as { content: Array<{ type: string; text?: string }> };
			};

			const startRes = runCase(
				`${timeoutText}\n${large}\n${"y".repeat(35_000)}`,
				1,
			);
			expect(startRes.content.map((b) => b.text).join("\n")).toContain(
				'"completed_calls"',
			);

			const middleRes = runCase(
				`${large}\n${timeoutText}\n${"y".repeat(35_000)}`,
				1,
			);
			expect(middleRes.content.map((b) => b.text).join("\n")).toContain(
				'"completed_calls"',
			);

			const manyRes = runCase(timeoutText, 1000);
			const wire = manyRes.content.map((b) => b.text ?? "").join("\n");
			expect(Buffer.byteLength(wire, "utf8")).toBeLessThanOrEqual(B_CAP);
			const summary = JSON.parse(manyRes.content.at(-1)?.text ?? "{}") as {
				completed_calls: unknown[];
				total_calls: number;
				omitted_calls: number;
				calls_ptr?: string;
			};
			expect(summary.total_calls).toBe(1000);
			expect(summary.omitted_calls).toBeGreaterThan(0);
			expect(summary.calls_ptr).toBeTruthy();
			if (summary.calls_ptr) {
				const allCalls = JSON.parse(
					readFileSync(summary.calls_ptr, "utf8"),
				) as unknown[];
				expect(allCalls.length).toBe(1000);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R2: includes current image token cost in turn-end compaction trigger check", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a4-r2-"));
		try {
			const model = { contextWindow: 8192 };
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const run = (block: AssistantContentBlockLike) => {
				const mock = createPiFlagMock();
				ctxSnrPlugin(mock.api, { model, spillDir: dir });
				const old = {
					role: "toolResult",
					toolCallId: "old",
					toolName: "read",
					content: [{ type: "text", text: "x".repeat(4000) }],
				};
				const last = {
					role: "toolResult",
					toolCallId: "new",
					toolName: "read",
					content: [block],
				};
				const assistant = {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "new", name: "read", arguments: {} },
					],
					usage: { input: 5100, output: 20 },
				};
				const entries = [
					makeEntry("old", old),
					...Array.from({ length: 6 }, (_, i) =>
						makeEntry(`m${i}`, {
							role: "assistant",
							content: [{ type: "text", text: "ok" }],
						}),
					),
					makeEntry("asst", assistant),
					makeEntry("new", last),
				];
				const res = mock.emit(
					"turn_end",
					{
						outcome: "ok",
						message: assistant,
						toolResults: [last],
						entries: [],
						context: { contextEntries: entries },
						continue: false,
					},
					{ model },
				) as { entries?: Array<{ type: string }> };
				return (
					res.entries?.filter((e) => e.type === "context_edit").length ?? 0
				);
			};

			expect(run({ type: "text", text: "t".repeat(2857) })).toBe(1);
			expect(run(img)).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R3: preserves programmatic plugin defaults when CLI flags are omitted and honors explicit flags", async () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a4-r3-"));
		try {
			const prog = createPiFlagMock();
			const ctxState = ctxSnrPlugin(prog.api, {
				pressure: 0.88,
				spillDir: dir,
			});
			const ffHandle = await failFastPlugin(prog.api, {
				strictness: 0.94,
				spillDir: dir,
			});
			prog.emit("session_start", {});
			expect(ctxState.config.pressure).toBe(0.88);
			expect(ffHandle.getConfig().strictness).toBe(0.94);

			const flagged = createPiFlagMock({
				"ctx-pressure": "0.7",
				"ff-strictness": "0.6",
			});
			const ctxState2 = ctxSnrPlugin(flagged.api, {
				pressure: 0.88,
				spillDir: dir,
			});
			const ffHandle2 = await failFastPlugin(flagged.api, {
				strictness: 0.94,
				spillDir: dir,
			});
			flagged.emit("session_start", {});
			expect(ctxState2.config.pressure).toBe(0.7);
			expect(ffHandle2.getConfig().strictness).toBe(0.6);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R4: preserves all affordable image-adjacent captions standalone for n = 8, 9, 10", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-a4-r4-"));
		try {
			const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
			const policy = resolveRuntimeConfig({
				model: { contextWindow: 32_768 },
			}).ctx;
			for (const n of [8, 9, 10]) {
				const blocks = Array.from({ length: n }, (_, i) => [
					img,
					{ type: "text", text: `title${i}`.padEnd(220, "a") },
					{ type: "text", text: "x".repeat(7000) },
				]).flat();
				const res = admitMixedToolBlocks({
					blocks,
					turnIndex: 1,
					callId: `mix_${n}`,
					policy,
					occupancy: 0.9,
					spillDir: dir,
				});
				const standalone = res.blocks.filter(
					(b) =>
						typeof b.text === "string" &&
						b.text.startsWith("title") &&
						b.text.length === 220,
				).length;
				const textBytes = res.blocks.reduce(
					(s, b) =>
						s +
						(typeof b.text === "string"
							? Buffer.byteLength(b.text, "utf8")
							: 0),
					0,
				);
				expect(standalone).toBe(n);
				expect(res.blocks.filter((b) => b.type === "image").length).toBe(n);
				expect(textBytes).toBeLessThanOrEqual(res.budgetBytes);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("R5 & R6: resets reused toolCallIds and preserves non-root trailing slashes in URLs", () => {
		const reused = buildStateAnchor({
			entries: [
				makeEntry("e0", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "again",
							name: "write",
							arguments: { path: "absent.txt" },
						},
					],
				}),
				makeEntry("e1", {
					role: "toolResult",
					toolCallId: "again",
					toolName: "write",
					isError: true,
					content: [{ type: "text", text: "failed" }],
				}),
				makeEntry("e2", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "again",
							name: "read",
							arguments: { path: "notes.txt" },
						},
					],
				}),
				makeEntry("e3", {
					role: "toolResult",
					toolCallId: "again",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "ok" }],
				}),
			],
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: [],
		});
		expect(reused.files_written).toEqual([]);
		expect(reused.failed_cmds).toContain("write absent.txt");

		const target = "https://example.invalid/reports/";
		const other = "https://example.invalid/reports";
		const fetched = buildStateAnchor({
			entries: [
				makeEntry("f0", {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "wf",
							name: "web_fetch",
							arguments: { url: target },
						},
					],
				}),
				makeEntry("f1", {
					role: "toolResult",
					toolCallId: "wf",
					toolName: "web_fetch",
					isError: false,
					content: [{ type: "text", text: `Next page: ${other}` }],
				}),
			],
			epoch: 1,
			rhoHat: 0.42,
			compactedPtrs: [],
		});
		expect(fetched.verified_addrs_urls).not.toContain(other);
		expect(fetched.mentioned_addrs_urls).toContain(other);
	});
});
