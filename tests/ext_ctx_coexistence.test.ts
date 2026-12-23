import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	ctxSnrPlugin,
	handleToolResult,
	handleTurnEnd,
	type PiExtensionApiLike,
	type PiExtensionContextLike,
	readModelContext,
	reconstructBranchTokens,
} from "../src/extensions/ctx_snr_plugin.ts";

const PKG_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

function createMockPi(flagOverrides: Record<string, boolean | string> = {}) {
	const handlers = new Map<
		string,
		Array<(event: unknown, ctx: PiExtensionContextLike) => unknown>
	>();
	const flags = new Map<string, boolean | string | undefined>();
	const entries: Array<{ customType: string; data: unknown }> = [];

	const api: PiExtensionApiLike = {
		on: (event, handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerFlag: (name, options) => {
			if (!(name in flagOverrides) && options.default !== undefined) {
				flags.set(name, options.default);
			}
		},
		getFlag: (name) =>
			name in flagOverrides ? flagOverrides[name] : flags.get(name),
		appendEntry: (customType, data) => {
			entries.push({ customType, data });
		},
	};

	const emit = (
		event: string,
		payload: unknown,
		ctx?: PiExtensionContextLike,
	) => {
		const list = handlers.get(event) ?? [];
		let last: unknown;
		for (const fn of list) {
			last = fn(payload, ctx ?? {});
		}
		return last;
	};

	return { api, handlers, flags, entries, emit };
}

describe("standalone ctx_snr_plugin manifest, live model_select, and hook isolation", () => {
	test("declares valid pi-package manifest, adapts live on model_select, persists state, and avoids provider-hook collisions", () => {
		const pkg = JSON.parse(
			readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"),
		) as {
			name?: string;
			private?: boolean;
			keywords?: string[];
			peerDependencies?: Record<string, string>;
			pi?: { extensions?: string[] };
		};
		expect(pkg.name).toBe("pi-adafastfailcpt");
		expect(pkg.private).not.toBe(true);
		expect(pkg.keywords).toContain("pi-package");
		expect(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]).toBe(
			">=1.10.0",
		);
		expect(pkg.pi?.extensions?.length).toBe(2);
		for (const rel of pkg.pi?.extensions ?? []) {
			expect(
				readFileSync(path.join(PKG_ROOT, rel), "utf8").length,
			).toBeGreaterThan(0);
		}

		const mock = createMockPi({ "ctx-pressure": "0.6" });
		const state = ctxSnrPlugin(mock.api);
		expect(mock.api.getFlag("ctx-pressure")).toBe("0.6");
		expect(state.config.spillDir).toContain("pi-adafastfailcpt");

		const dsModel = {
			provider: "deepseek",
			id: "deepseek-v4-flash-vision-exp",
			contextWindow: 1_000_000,
			cost: { input: 1.0, cacheRead: 0.02 },
			compat: { requiresReasoningContentOnAssistantMessages: true },
		};
		const localModel = {
			provider: "llama.cpp",
			id: "local-131k",
			contextWindow: 131_072,
			cost: { input: 0, cacheRead: 0 },
		};

		mock.emit("session_start", {}, { model: dsModel });
		const dsUHigh = state.config.ctx.uHigh;
		const dsBMax = state.config.ctx.bMax;
		expect(readModelContext({ model: dsModel })?.contextWindow).toBe(1_000_000);

		mock.emit("model_select", { model: localModel }, { model: localModel });
		expect(state.config.ctx.contextWindow).toBe(131_072);
		expect(state.config.ctx.uHigh).toBeLessThan(dsUHigh);
		expect(state.config.ctx.bMax).toBeLessThan(dsBMax);
		expect(mock.entries.length).toBeGreaterThanOrEqual(2);
		expect(mock.entries.at(-1)?.customType).toBe("pi-adafastfailcpt:ctx-state");

		expect(
			handleToolResult(
				{ toolCallId: "c1", content: [{ type: "text", text: "tiny ok" }] },
				{ model: localModel },
				state,
			),
		).toBeUndefined();

		expect(
			handleTurnEnd(
				{
					outcome: "ok",
					message: { role: "assistant", stopReason: "stop", content: [] },
					toolResults: [],
					entries: [],
					continue: false,
					context: { contextEntries: [] },
				},
				{ model: localModel },
				state,
			),
		).toBeUndefined();

		const ourHooks = new Set(mock.handlers.keys());
		for (const forbidden of [
			"before_provider_request",
			"before_provider_headers",
			"before_agent_start",
			"cache_warming_decision",
		]) {
			expect(ourHooks.has(forbidden)).toBe(false);
		}
	});

	test("tracks intra-turn turnAddedTok, reconstructs branch on resume, resets on abort, and returns modified deref slices", () => {
		const dir = mkdtempSync(path.join(os.tmpdir(), "ada-ctx-life-"));
		try {
			const model = {
				provider: "local",
				id: "local-131k",
				contextWindow: 131_072,
				cost: { input: 0, cacheRead: 0 },
			};
			const branch = [
				{
					id: "m1",
					type: "message",
					message: { role: "user", content: "start task" },
				},
				{
					id: "m2",
					type: "message",
					message: {
						role: "toolResult",
						content: [{ type: "text", text: "Z".repeat(40_000) }],
					},
				},
				{
					id: "e1",
					type: "context_edit",
					targetId: "m2",
					replacement: { content: [{ type: "text", text: "tombstone" }] },
				},
			];
			expect(reconstructBranchTokens(branch, 0.42)).toBeLessThan(100);

			const mock = createMockPi({ "ctx-pressure": "0.35" });
			const state = ctxSnrPlugin(mock.api, {
				model,
				pressure: 0.35,
				spillDir: dir,
				displaySpillDir: "/var/spool/cm-out",
				flat: true,
			});

			// Resume with getContextUsage() unavailable -> uses getBranch reconstruction.
			mock.emit(
				"session_start",
				{},
				{
					model,
					sessionManager: { getBranch: () => branch },
				},
			);
			expect(state.lastPromptTok).toBe(reconstructBranchTokens(branch, 0.42));
			expect(state.turnAddedTok).toBe(0);

			// Resume with finite positive getContextUsage() -> prefers usage tokens.
			mock.emit(
				"session_start",
				{},
				{
					model,
					getContextUsage: () => ({
						tokens: 45_000,
						contextWindow: 131_072,
						percent: 34,
					}),
				},
			);
			expect(state.lastPromptTok).toBe(45_000);

			// Multi-result turn with static getContextUsage(): turnAddedTok accumulates.
			mock.emit(
				"turn_start",
				{ turnIndex: 1 },
				{
					model,
					getContextUsage: () => ({
						tokens: 45_000,
						contextWindow: 131_072,
						percent: 34,
					}),
				},
			);
			const varied15k = Array.from(
				{ length: 750 },
				(_, i) =>
					`row_${i.toString(36)}_${((i * 2654435761) >>> 0).toString(16)}\n`,
			)
				.join("")
				.slice(0, 15_000);
			const r1 = mock.emit(
				"tool_result",
				{
					toolCallId: "t1",
					content: [{ type: "text", text: varied15k }],
				},
				{
					model,
					getContextUsage: () => ({
						tokens: 45_000,
						contextWindow: 131_072,
						percent: 34,
					}),
				},
			) as { content: Array<{ type: string; text?: string }> } | undefined;
			expect(r1).toBeUndefined();
			expect(state.turnAddedTok).toBeGreaterThan(5_000);

			// Deref > 32,768 B returns modified replacement with zero new spill files.
			mock.emit(
				"tool_call",
				{
					toolCallId: "d1",
					input: { command: "cat /var/spool/cm-out/t0_prev.log" },
				},
				{ model },
			);
			const rDeref = mock.emit(
				"tool_result",
				{
					toolCallId: "d1",
					content: [{ type: "text", text: "D".repeat(35_000) }],
				},
				{ model },
			) as { content: Array<{ type: string; text?: string }> } | undefined;
			expect(rDeref).toBeDefined();
			expect(
				Buffer.byteLength(rDeref?.content[0]?.text ?? "", "utf8"),
			).toBeLessThanOrEqual(32_768);
			expect(readdirSync(dir).length).toBe(0);

			// Aborted turn resets turnAddedTok cleanly.
			mock.emit(
				"turn_end",
				{
					outcome: "aborted",
					message: { role: "assistant", stopReason: "aborted", content: [] },
					toolResults: [],
					entries: [],
					continue: false,
					context: { contextEntries: [] },
				},
				{ model },
			);
			expect(state.turnAddedTok).toBe(0);

			// Mixed blocks stay in-place on spill.
			mock.emit("turn_start", { turnIndex: 2 }, { model });
			const img = { type: "image", mimeType: "image/png", data: "AAAA" };
			const mixed = mock.emit(
				"tool_result",
				{
					toolCallId: "mx1",
					content: [
						{ type: "text", text: "caption" },
						img,
						{ type: "text", text: "M".repeat(40_000) },
					],
				},
				{ model },
			) as { content: Array<{ type: string; text?: string }> } | undefined;
			expect(mixed).toBeDefined();
			expect(mixed?.content.map((b) => b.type)).toEqual([
				"text",
				"image",
				"text",
			]);
			expect(mixed?.content[0]?.text).toBe("caption");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
