import { describe, expect, test } from "bun:test";
import type { BashOperationsLike } from "../src/engines/watchdog.ts";
import {
	emitLivenessNotice,
	failFastPlugin,
	type PiFailFastApiLike,
	type PiFailFastContextLike,
} from "../src/extensions/fail_fast_plugin.ts";

describe("standalone fail_fast_plugin registration and non-blocking TUI status", () => {
	test("registers decorated bash tool, user_bash, codemode guard, and non-blocking ctx.ui.setStatus", async () => {
		const handlers = new Map<
			string,
			Array<(event: unknown, ctx: PiFailFastContextLike) => unknown>
		>();
		const registeredTools: unknown[] = [];
		const flags = new Map<string, boolean | string | undefined>();
		const statuses: Array<{ key: string; text: string | undefined }> = [];
		const modalCalls: string[] = [];

		const mockCtx: PiFailFastContextLike & {
			ui: {
				setStatus: (k: string, t: string | undefined) => void;
				confirm: () => Promise<boolean>;
				select: () => Promise<undefined>;
			};
		} = {
			hasUI: true,
			mode: "tui",
			ui: {
				setStatus: (key, text) => {
					statuses.push({ key, text });
				},
				confirm: async () => {
					modalCalls.push("confirm");
					return false;
				},
				select: async () => {
					modalCalls.push("select");
					return undefined;
				},
			},
		};

		const api: PiFailFastApiLike = {
			on: (event, handler) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
			},
			registerFlag: (name, options) => {
				if (options.default !== undefined) flags.set(name, options.default);
			},
			getFlag: (name) => flags.get(name),
			registerTool: (tool) => registeredTools.push(tool),
		};

		const fakeOps: BashOperationsLike = {
			exec: async (_cmd, _cwd, opts) => {
				opts.onData(Buffer.from("ok\n", "utf8"));
				return { exitCode: 0 };
			},
		};

		const handle = await failFastPlugin(api, {
			strictness: 0.4,
			hardCaps: { maxBashSec: 45, maxCodemodeMs: 60_000 },
			piCodingAgent: {
				createLocalBashOperations: () => fakeOps,
				createBashToolDefinition: (cwd, options) => ({
					name: "bash",
					cwd,
					operations: options?.operations,
				}),
			},
		});

		expect(handle.bashWrapped).toBe(true);
		expect(registeredTools.length).toBe(1);
		expect(handlers.has("user_bash")).toBe(true);
		expect(handlers.has("tool_call")).toBe(true);
		expect(handlers.has("tool_result")).toBe(true);
		expect(handle.getConfig().spillDir).toContain("pi-adafastfailcpt");

		for (const fn of handlers.get("session_start") ?? []) {
			fn({}, mockCtx);
		}
		expect(statuses.at(-1)?.text).toBeUndefined();

		emitLivenessNotice(mockCtx, "pi-adafastfailcpt:liveness", {
			command: "make build",
			phase: "warn",
			previousPhase: "ok",
			reason: "silence",
			liveness: 0.35,
			phiIdle: 3.1,
			hWall: 0.05,
			tSilentMs: 18_000,
			elapsedMs: 25_000,
			family: "build_test",
		});
		expect(statuses.at(-1)?.text).toContain("FF-WARN");
		emitLivenessNotice(mockCtx, "pi-adafastfailcpt:liveness", null);
		expect(statuses.at(-1)?.text).toBeUndefined();
		expect(modalCalls).toEqual([]);

		const tcEvent = {
			toolName: "codemode",
			input: { code: "return 1;" },
		};
		for (const fn of handlers.get("tool_call") ?? []) {
			fn(tcEvent, mockCtx);
		}
		expect(tcEvent.input.code).toBe(
			'// @options: {"timeout_ms":60000}\nreturn 1;',
		);

		let trResult: { content?: unknown[] } | undefined;
		for (const fn of handlers.get("tool_result") ?? []) {
			trResult = fn(
				{
					toolName: "codemode",
					isError: true,
					details: { calls: [{ id: "c1", name: "bash", status: "ok" }] },
					content: [{ type: "text", text: "Script timed out" }],
				},
				mockCtx,
			) as { content?: unknown[] } | undefined;
		}
		expect(trResult?.content?.length).toBe(2);
	});
});
