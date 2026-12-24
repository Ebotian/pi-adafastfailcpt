import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BashOperationsLike } from "../src/engines/watchdog.ts";
import defaultCtxSnrPlugin, {
	type PiExtensionApiLike,
} from "../src/extensions/ctx_snr_plugin.ts";
import defaultFailFastPlugin, {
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

	test("never calls pi.appendEntry during extension load even if bash exports fail", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-adafast-degraded-"));
		try {
			const pkgRoot = path.resolve(import.meta.dir, "..");
			const isolatedPkg = path.join(tmpDir, "isolated-pkg");
			mkdirSync(isolatedPkg, { recursive: true });
			cpSync(path.join(pkgRoot, "dist"), path.join(isolatedPkg, "dist"), {
				recursive: true,
			});
			cpSync(
				path.join(pkgRoot, "package.json"),
				path.join(isolatedPkg, "package.json"),
			);
			const builtFf = path.join(
				isolatedPkg,
				"dist",
				"extensions",
				"fail_fast_plugin.js",
			);
			const script = `
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const mod = await import(pathToFileURL(${JSON.stringify(builtFf)}).href);
let runtimeReady = false;
const entries = [];
const handlers = new Map();
const api = {
	on: (ev, fn) => {
		const list = handlers.get(ev) ?? [];
		list.push(fn);
		handlers.set(ev, list);
	},
	registerFlag: () => {},
	getFlag: () => undefined,
	registerTool: () => {},
	appendEntry: (customType, data) => {
		if (!runtimeReady) {
			throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
		}
		entries.push({ customType, data });
	},
};
const res = await mod.failFastPlugin(api, {});
assert.equal(res.bashWrapped, false);
assert.equal(entries.length, 0);
runtimeReady = true;
for (const fn of handlers.get("session_start") ?? []) {
	fn({}, {});
}
assert.equal(entries.some((e) => e.customType === "pi-adafastfailcpt:ff-state" && e.data.bashWrapped === false), true);
assert.equal(entries.some((e) => e.customType === "pi-adafastfailcpt:ff-degraded" && e.data.reason === "pi_coding_agent_unavailable"), true);
`;
			const sub = spawnSync("node", ["--input-type=module", "-e", script], {
				cwd: tmpDir,
				encoding: "utf8",
				env: { ...process.env, NODE_PATH: "" },
			});
			expect(sub.stderr).toBe("");
			expect(sub.status).toBe(0);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("default entrypoints load PI_CODING_AGENT_DIR/pi-adafastfailcpt.json with flag overrides", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-adafast-defaults-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		const prevExplicit = process.env.PI_ADAFASTFAILCPT_CONFIG;
		try {
			writeFileSync(
				path.join(tmpDir, "pi-adafastfailcpt.json"),
				JSON.stringify({
					pressure: 0.35,
					strictness: 0.9,
					assistMode: "assist",
					streamObserve: true,
					experimentalFoldTruncatedThinking: false,
					hardCaps: {
						defaultBashSec: 30,
						maxBashSec: 180,
						maxCodemodeMs: 240_000,
					},
				}),
				"utf8",
			);
			process.env.PI_CODING_AGENT_DIR = tmpDir;
			delete process.env.PI_ADAFASTFAILCPT_CONFIG;

			const flagDefaults = new Map<string, boolean | string | undefined>();
			const flagValues = new Map<string, boolean | string | undefined>();
			const handlers = new Map<
				string,
				Array<(event: unknown, ctx: PiFailFastContextLike) => unknown>
			>();
			const api: PiFailFastApiLike & PiExtensionApiLike = {
				on: (event, handler) => {
					const list = handlers.get(event) ?? [];
					list.push(
						handler as (event: unknown, ctx: PiFailFastContextLike) => unknown,
					);
					handlers.set(event, list);
				},
				registerFlag: (name, options) => {
					flagDefaults.set(name, options.default);
					if (options.default !== undefined && !flagValues.has(name)) {
						flagValues.set(name, options.default);
					}
				},
				getFlag: (name) => flagValues.get(name),
				registerTool: () => {},
			};

			defaultCtxSnrPlugin(api);
			await defaultFailFastPlugin(api);

			expect(flagDefaults.get("ctx-pressure")).toBe("0.35");
			expect(flagDefaults.get("ctx-assist-mode")).toBe("assist");
			expect(flagDefaults.get("ctx-stream-observe")).toBe(true);
			expect(flagDefaults.get("ctx-fold-truncated-thinking")).toBe(false);
			expect(flagDefaults.get("ff-strictness")).toBe("0.9");
			expect(flagDefaults.get("ff-max-bash-sec")).toBe("180");
			expect(flagDefaults.get("ff-max-codemode-ms")).toBe("240000");

			const tcEvent = { toolName: "codemode", input: { code: "return 1;" } };
			for (const fn of handlers.get("tool_call") ?? []) {
				fn(tcEvent, {});
			}
			expect(tcEvent.input.code).toBe(
				'// @options: {"timeout_ms":240000}\nreturn 1;',
			);

			// Explicit CLI flag overrides declarative config cleanly
			flagValues.set("ff-max-codemode-ms", "60000");
			const tcOverride = {
				toolName: "codemode",
				input: { code: "return 2;" },
			};
			for (const fn of handlers.get("tool_call") ?? []) {
				fn(tcOverride, {});
			}
			expect(tcOverride.input.code).toBe(
				'// @options: {"timeout_ms":60000}\nreturn 2;',
			);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			if (prevExplicit === undefined)
				delete process.env.PI_ADAFASTFAILCPT_CONFIG;
			else process.env.PI_ADAFASTFAILCPT_CONFIG = prevExplicit;
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
