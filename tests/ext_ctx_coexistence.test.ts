import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	ctxSnrPlugin,
	handleToolResult,
	handleTurnEnd,
	type PiExtensionApiLike,
	type PiExtensionContextLike,
	readModelContext,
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
		expect(pkg.peerDependencies?.["@earendil-works/pi-coding-agent"]).toBe("*");
		expect(pkg.pi?.extensions?.length).toBe(2);
		for (const rel of pkg.pi?.extensions ?? []) {
			expect(existsSync(path.join(PKG_ROOT, rel))).toBe(true);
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
});
