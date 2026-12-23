import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const ffMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "fail_fast_plugin.js"))
			.href
	);
	let samples = 0;

	const createMock = (settings = {}) => {
		const handlers = new Map();
		const tools = [];
		const entries = [];
		const statuses = [];
		const api = {
			on: (ev, fn) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			registerTool: (t) => tools.push(t),
			appendEntry: (t, d) => entries.push({ t, d }),
			getSettings: () => settings,
		};
		const emit = (ev, payload = {}, ctx = {}) => {
			let last;
			for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
			return last;
		};
		return { api, emit, handlers, tools, entries, statuses };
	};

	// 1. Real Pi registration succeeds.
	const real = createMock({ shellPath: "/bin/bash" });
	const resReal = await ffMod.failFastPlugin(real.api, { spillDir: workDir });
	assert.equal(resReal.bashWrapped, true);
	assert.equal(real.tools.length, 1);
	assert.ok(real.handlers.has("user_bash"));
	samples += 1;

	// 2. Throwing ctx.ui.setStatus must not throw or affect callers.
	assert.doesNotThrow(() =>
		ffMod.emitLivenessNotice(
			{
				hasUI: true,
				mode: "tui",
				ui: {
					setStatus: () => {
						throw new Error("UI crashed");
					},
				},
			},
			"k",
			{
				command: "make",
				phase: "warn",
				previousPhase: "ok",
				reason: "silence",
				liveness: 0.4,
				phiIdle: 2,
				hWall: 0.1,
				tSilentMs: 5000,
				elapsedMs: 6000,
				family: "build_test",
			},
		),
	);
	samples += 1;

	// 3. Hot-switch shellCommandPrefix & explicit opts.commandPrefix precedence (zero double prefix).
	let seenCmd = "";
	const settingsObj = { shellPath: "/bin/sh", shellCommandPrefix: "echo A;" };
	const hot = createMock(settingsObj);
	await ffMod.failFastPlugin(hot.api, {
		spillDir: workDir,
		piCodingAgent: {
			createLocalBashOperations: () => ({
				exec: async (cmd, _cwd, opts) => {
					seenCmd = cmd;
					opts.onData(Buffer.from("ok"));
					return { exitCode: 0 };
				},
			}),
			createBashToolDefinition: (_cwd, opts) => ({
				opts,
				execute: async (cmd) => {
					const hooked = opts.spawnHook({
						command: cmd,
						cwd: workDir,
						env: process.env,
					});
					return opts.operations.exec(hooked.command, hooked.cwd, {
						onData: () => {},
					});
				},
			}),
		},
	});
	// Static commandPrefix must NOT be passed so hot-switching works cleanly.
	assert.equal(hot.tools[0].opts.commandPrefix, undefined);
	await hot.tools[0].execute("id");
	assert.equal(seenCmd, "echo A;\nid");
	settingsObj.shellCommandPrefix = "echo B;";
	await hot.tools[0].execute("id");
	assert.equal(seenCmd, "echo B;\nid");
	// user_bash does not double-prefix.
	const ub = hot.emit("user_bash", {}, { hasUI: false });
	await ub.operations.exec("id", workDir, { onData: () => {} });
	assert.equal(seenCmd, "id");
	samples += 3;

	// 4. Flat mode forwarding.
	const flatMock = createMock();
	const flatRes = await ffMod.failFastPlugin(flatMock.api, {
		spillDir: workDir,
		flat: true,
	});
	assert.equal(flatRes.getConfig().flat, true);
	samples += 1;

	// 5. Headless mode emits no setStatus calls; RPC mode emits setStatus.
	let rpcCalls = 0;
	ffMod.emitLivenessNotice(
		{
			hasUI: true,
			mode: "rpc",
			ui: {
				setStatus: () => {
					rpcCalls += 1;
				},
			},
		},
		"k",
		null,
	);
	assert.equal(rpcCalls, 1);
	let headlessCalls = 0;
	ffMod.emitLivenessNotice(
		{
			hasUI: false,
			mode: "print",
			ui: {
				setStatus: () => {
					headlessCalls += 1;
				},
			},
		},
		"k",
		null,
	);
	assert.equal(headlessCalls, 0);
	samples += 2;

	return {
		samples,
		metrics: {
			real_pi_registered: true,
			ui_error_isolated: true,
			prefix_hotswitch_ok: true,
			flat_forwarded: true,
			rpc_ok: true,
		},
	};
}
