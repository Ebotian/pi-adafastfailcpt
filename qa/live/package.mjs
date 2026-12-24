import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function discoverGlobalPiPkg() {
	const which = spawnSync("which", ["pi"], { encoding: "utf8" });
	if (which.status !== 0) return null;
	const shimPath = which.stdout.trim();
	if (!shimPath || !fs.existsSync(shimPath)) return null;
	let target = shimPath;
	try {
		const content = fs.readFileSync(shimPath, "utf8");
		const m = content.match(/^# cmd-shim-target=(.+)$/m);
		if (m?.[1]) {
			target = m[1].trim();
		} else {
			target = fs.realpathSync(shimPath);
		}
	} catch {
		try {
			target = fs.realpathSync(shimPath);
		} catch {
			return null;
		}
	}
	// Walk upward to find package.json for @earendil-works/pi-coding-agent
	let dir = path.dirname(target);
	for (let i = 0; i < 6; i += 1) {
		const pj = path.join(dir, "package.json");
		if (fs.existsSync(pj)) {
			try {
				const pkg = JSON.parse(fs.readFileSync(pj, "utf8"));
				if (pkg.name === "@earendil-works/pi-coding-agent") {
					return { dir, version: String(pkg.version ?? "unknown") };
				}
			} catch {
				// keep walking
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	return null;
}

function findNode22() {
	const candidates = [
		process.env.QA_NODE22_BIN,
		process.env.TMPDIR
			? path.join(process.env.TMPDIR, "node22", "bin", "node")
			: null,
		path.join(os.homedir(), ".cache", "agy-tmp", "node22", "bin", "node"),
	].filter(Boolean);
	for (const bin of candidates) {
		if (!fs.existsSync(bin)) continue;
		const r = spawnSync(bin, ["-v"], { encoding: "utf8" });
		if (r.status === 0 && r.stdout.trim().startsWith("v22.")) {
			return { bin, version: r.stdout.trim() };
		}
	}
	return null;
}

function runRuntimeSmoke(runtimeBin, consumerDir, manifest, label) {
	const script = `
import assert from "node:assert/strict";
const manifest = ${JSON.stringify({
		rootExports: manifest.rootExports,
		subpathExports: manifest.subpathExports,
	})};
const root = await import("pi-adafastfailcpt");
const ctx = await import("pi-adafastfailcpt/ctx-snr");
const ff = await import("pi-adafastfailcpt/fail-fast");
assert.deepEqual(Object.keys(root).sort(), [...manifest.rootExports].sort(), "root exports mismatch");
assert.deepEqual(Object.keys(ctx).sort(), [...manifest.subpathExports["./ctx-snr"]].sort(), "./ctx-snr exports mismatch");
assert.deepEqual(Object.keys(ff).sort(), [...manifest.subpathExports["./fail-fast"]].sort(), "./fail-fast exports mismatch");
const cfg = root.resolveRuntimeConfig({});
assert.ok(cfg.ctx.pressure >= 0 && cfg.ctx.pressure <= 1);
const adm = root.admitToolOutput({
	rawText: "hello ok",
	turnIndex: 1,
	callId: "pkg_smoke",
	policy: root.deriveCtxPolicy({ contextWindow: 131072 }),
	occupancy: 0.2,
	skipDiskWrite: true,
});
assert.equal(adm.text, "hello ok");
console.log(JSON.stringify({ ok: true, rootCount: Object.keys(root).length }));
`;
	const scriptPath = path.join(consumerDir, `smoke-${label}.mjs`);
	fs.writeFileSync(scriptPath, script, "utf8");
	const res = spawnSync(runtimeBin, [scriptPath], {
		cwd: consumerDir,
		encoding: "utf8",
	});
	assert.equal(
		res.status,
		0,
		`runtime smoke failed (${label}):\n${res.stdout}\n${res.stderr}`,
	);
	const out = JSON.parse(res.stdout.trim());
	assert.equal(out.ok, true);
	assert.equal(out.rootCount, manifest.rootExports.length);
}

function runPiHostSmoke(nodeBin, piPkgDir, pkgDir, workDir, label) {
	const loaderUrl = pathToFileURL(
		path.join(piPkgDir, "dist", "core", "extensions", "loader.js"),
	).href;
	const ctxEntry = path.join(pkgDir, "src", "extensions", "ctx_snr_plugin.ts");
	const ffEntry = path.join(pkgDir, "src", "extensions", "fail_fast_plugin.ts");
	const hostCwd = path.join(workDir, `pi-cwd-${label}`);
	const agentDir = path.join(workDir, `pi-agent-${label}`);
	fs.mkdirSync(hostCwd, { recursive: true });
	fs.mkdirSync(agentDir, { recursive: true });
	const script = `
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const loader = await import(${JSON.stringify(loaderUrl)});
const entries = [${JSON.stringify(ctxEntry)}, ${JSON.stringify(ffEntry)}];
// Keep runtime unpatched during loadExtensions so any load-time action method throws immediately.
const runtime = typeof loader.createExtensionRuntime === "function" ? loader.createExtensionRuntime() : {};
const persisted = [];
const res1 = await loader.loadExtensions(entries, ${JSON.stringify(hostCwd)}, undefined, runtime);
assert.equal(res1.errors.length, 0, "load1 errors: " + JSON.stringify(res1.errors));
assert.equal(res1.extensions.length, 2, "expected 2 extensions");
runtime.appendEntry = (customType, data) => persisted.push({ customType, data });
const ctxExt = res1.extensions.find((e) => e.resolvedPath.endsWith("ctx_snr_plugin.ts"));
const ffExt = res1.extensions.find((e) => e.resolvedPath.endsWith("fail_fast_plugin.ts"));
assert.ok(ctxExt, "ctx extension loaded");
assert.ok(ffExt, "ff extension loaded");
assert.ok(ctxExt.handlers.has("tool_result"), "ctx handles tool_result");
assert.ok(ctxExt.handlers.has("session_compact"), "ctx handles session_compact");
assert.ok(ctxExt.handlers.has("session_tree"), "ctx handles session_tree");
assert.ok(ffExt.handlers.has("user_bash"), "ff handles user_bash");
assert.ok(ffExt.tools.has("bash"), "ff registers bash tool");
// Invoke minimal handlers to confirm runtime execution without errors.
const fakeCtx = {
	hasUI: false,
	mode: "print",
	model: { provider: "llama.cpp", id: "local", contextWindow: 131072 },
	sessionManager: { getSessionId: () => "pkg-host-sess", getBranch: () => [], getEntries: () => [] },
};
for (const fn of ctxExt.handlers.get("session_start") ?? []) {
	await fn({}, fakeCtx);
}
for (const fn of ffExt.handlers.get("session_start") ?? []) {
	await fn({}, fakeCtx);
}
assert.equal(
	persisted.some((e) => e.customType === "pi-adafastfailcpt:ff-state" && e.data?.bashWrapped === true),
	true,
	"expected bashWrapped=true in ff-state",
);
for (const fn of ctxExt.handlers.get("tool_result") ?? []) {
	await fn({ toolName: "bash", toolCallId: "tc1", content: [{ type: "text", text: "ok" }] }, fakeCtx);
}
for (const fn of ffExt.handlers.get("user_bash") ?? []) {
	const r = await fn({}, fakeCtx);
	assert.ok(r && r.operations, "user_bash returns operations");
}
// Shutdown & reload cycle with declarative pi-adafastfailcpt.json and unpatched runtime.
for (const ext of res1.extensions) {
	for (const fn of ext.handlers.get("session_shutdown") ?? []) {
		await fn({}, fakeCtx);
	}
}
fs.writeFileSync(
	path.join(${JSON.stringify(agentDir)}, "pi-adafastfailcpt.json"),
	JSON.stringify({
		pressure: 0.35,
		strictness: 0.9,
		assistMode: "assist",
		streamObserve: true,
		foldTruncatedThinking: true,
		hardCaps: { defaultBashSec: 30, maxBashSec: 180, maxCodemodeMs: 240000 },
	}),
	"utf8",
);
if (typeof loader.clearExtensionCache === "function") {
	loader.clearExtensionCache();
}
const reloadRuntime = typeof loader.createExtensionRuntime === "function" ? loader.createExtensionRuntime() : {};
const res2 = await loader.loadExtensions(entries, ${JSON.stringify(hostCwd)}, undefined, reloadRuntime);
assert.equal(res2.errors.length, 0, "reload errors: " + JSON.stringify(res2.errors));
assert.equal(res2.extensions.length, 2, "expected 2 extensions after reload");
const ctxExt2 = res2.extensions.find((e) => e.resolvedPath.endsWith("ctx_snr_plugin.ts"));
const ffExt2 = res2.extensions.find((e) => e.resolvedPath.endsWith("fail_fast_plugin.ts"));
assert.equal(ctxExt2.flags.get("ctx-pressure")?.default, "0.35");
assert.equal(ctxExt2.flags.get("ctx-assist-mode")?.default, "assist");
assert.equal(ctxExt2.flags.get("ctx-stream-observe")?.default, true);
assert.equal(ctxExt2.flags.get("ctx-fold-truncated-thinking")?.default, true);
assert.equal(ffExt2.flags.get("ff-strictness")?.default, "0.9");
assert.equal(ffExt2.flags.get("ff-max-bash-sec")?.default, "180");
assert.equal(ffExt2.flags.get("ff-max-codemode-ms")?.default, "240000");
assert.ok(ffExt2.tools.has("bash"), "ff registers bash tool on reload");
for (const ext of res2.extensions) {
	for (const fn of ext.handlers.get("session_shutdown") ?? []) {
		await fn({}, fakeCtx);
	}
}
console.log(JSON.stringify({
	ok: true,
	persistedEntries: persisted.length,
	ctxHandlers: [...ctxExt.handlers.keys()].sort(),
	ffHandlers: [...ffExt.handlers.keys()].sort(),
	ffTools: [...ffExt.tools.keys()].sort(),
}));
`;
	const res = spawnSync(nodeBin, ["--input-type=module", "-e", script], {
		cwd: hostCwd,
		encoding: "utf8",
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: agentDir,
			PI_ADAFASTFAILCPT_CONFIG: "",
		},
	});
	assert.equal(
		res.status,
		0,
		`Pi host smoke failed (${label}):\n${res.stdout}\n${res.stderr}`,
	);
	return JSON.parse(res.stdout.trim());
}

export async function run({ root, workDir, manifest }) {
	let samples = 0;

	// 1. Fresh build + pack once into isolated workDir.
	execFileSync("bun", ["run", "build"], { cwd: root, stdio: "pipe" });
	const packDir = path.join(workDir, "pack");
	fs.mkdirSync(packDir, { recursive: true });
	execFileSync("bun", ["pm", "pack", "--destination", packDir], {
		cwd: root,
		stdio: "pipe",
	});
	const tgzFiles = fs
		.readdirSync(packDir)
		.filter((f) => f.startsWith("pi-adafastfailcpt-") && f.endsWith(".tgz"));
	assert.equal(tgzFiles.length, 1, `expected 1 tarball, got ${tgzFiles}`);
	const tarball = path.join(packDir, tgzFiles[0]);
	const sha256 = crypto
		.createHash("sha256")
		.update(fs.readFileSync(tarball))
		.digest("hex");
	samples += 1;

	// 2. Verify tarball contents (zero forbidden paths, required files present).
	const tarList = execFileSync("tar", ["-tzf", tarball], {
		encoding: "utf8",
	})
		.trim()
		.split("\n")
		.filter(Boolean);
	const forbidden = tarList.filter((e) =>
		/^package\/(todo|qa|tests|evidence)\/|\.log$/.test(e),
	);
	assert.deepEqual(forbidden, [], `forbidden files in tarball: ${forbidden}`);
	for (const reqFile of [
		"package/package.json",
		"package/dist/index.js",
		"package/dist/index.d.ts",
		"package/src/extensions/ctx_snr_plugin.ts",
		"package/src/extensions/fail_fast_plugin.ts",
	]) {
		assert.ok(tarList.includes(reqFile), `tarball missing ${reqFile}`);
	}
	samples += 1;

	// 3. Extract tarball into isolated consumer directory.
	const consumer = path.join(workDir, "consumer");
	const pkgDir = path.join(consumer, "node_modules", "pi-adafastfailcpt");
	fs.mkdirSync(pkgDir, { recursive: true });
	execFileSync("tar", ["-xzf", tarball, "-C", pkgDir, "--strip-components=1"]);
	fs.writeFileSync(
		path.join(consumer, "package.json"),
		JSON.stringify({ name: "consumer-smoke", private: true, type: "module" }),
		"utf8",
	);
	const packedPkg = JSON.parse(
		fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"),
	);
	assert.equal(
		packedPkg.peerDependencies?.["@earendil-works/pi-coding-agent"],
		">=1.10.0",
	);
	samples += 1;

	// 4. Runtime ESM smoke on local Node, real Node 22, and Bun.
	const node22 = findNode22();
	assert.ok(
		node22,
		"Real Node 22 binary not found (set QA_NODE22_BIN or install node22 under TMPDIR/.cache)",
	);
	runRuntimeSmoke(process.execPath, consumer, manifest, "node-local");
	samples += 1;
	runRuntimeSmoke(node22.bin, consumer, manifest, "node22");
	samples += 1;
	runRuntimeSmoke("bun", consumer, manifest, "bun");
	samples += 1;

	// 5. Strict NodeNext TypeScript consumer check across all 3 entrypoints.
	const peerScopeDst = path.join(consumer, "node_modules", "@earendil-works");
	fs.symlinkSync(
		path.join(root, "node_modules", "@earendil-works"),
		peerScopeDst,
	);
	fs.writeFileSync(
		path.join(consumer, "check.ts"),
		`import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ctxSnrPlugin, failFastPlugin, resolveRuntimeConfig } from "pi-adafastfailcpt";
import ctxDefault, { handleToolResult } from "pi-adafastfailcpt/ctx-snr";
import ffDefault, { handleCodemodeHooks } from "pi-adafastfailcpt/fail-fast";
export const ok = [ctxSnrPlugin, failFastPlugin, resolveRuntimeConfig, ctxDefault, handleToolResult, ffDefault, handleCodemodeHooks];
export type _Api = ExtensionAPI;
`,
		"utf8",
	);
	fs.writeFileSync(
		path.join(consumer, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				skipLibCheck: true,
				noEmit: true,
			},
			include: ["check.ts"],
		}),
		"utf8",
	);
	const tscBin = path.join(root, "node_modules", ".bin", "tsc");
	const tscRes = spawnSync(
		tscBin,
		["-p", path.join(consumer, "tsconfig.json")],
		{
			cwd: consumer,
			encoding: "utf8",
		},
	);
	assert.equal(
		tscRes.status,
		0,
		`NodeNext consumer tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`,
	);
	samples += 1;

	// 6. Dual Pi host matrix (locked 1.11.0 + minimum promised 1.10.0).
	const pi111Dir = path.join(
		root,
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
	);
	const pi111Ver = String(
		JSON.parse(fs.readFileSync(path.join(pi111Dir, "package.json"), "utf8"))
			.version,
	);
	assert.equal(
		pi111Ver,
		"1.11.0",
		`expected locked Pi 1.11.0, got ${pi111Ver}`,
	);
	const host111 = runPiHostSmoke(
		process.execPath,
		pi111Dir,
		pkgDir,
		workDir,
		"pi111",
	);
	samples += 1;

	const piGlobal = discoverGlobalPiPkg();
	assert.ok(
		piGlobal,
		"Global Pi >= 1.10.0 installation not found via `which pi`",
	);
	const [gMaj = 0, gMin = 0] = piGlobal.version.split(".").map(Number);
	assert.ok(
		gMaj > 1 || (gMaj === 1 && gMin >= 10),
		`expected Pi >= 1.10.0 global host, got ${piGlobal.version}`,
	);
	const host110 = runPiHostSmoke(
		process.execPath,
		piGlobal.dir,
		pkgDir,
		workDir,
		"pi110",
	);
	samples += 1;

	// 7. Static dual-graph check latency (<= 5000 ms) and peak RSS (<= 1 GiB).
	const t0 = performance.now();
	const dagRes = spawnSync("bun", ["scripts/check_dag.ts"], {
		cwd: root,
		encoding: "utf8",
	});
	const dagMs = performance.now() - t0;
	assert.equal(dagRes.status, 0, `check_dag failed:\n${dagRes.stderr}`);
	assert.ok(dagMs <= 5000, `check_dag took ${dagMs.toFixed(1)}ms > 5000ms`);
	const maxRssKiB = process.resourceUsage().maxRSS;
	const maxRssMiB = maxRssKiB / 1024;
	assert.ok(
		maxRssMiB <= 1024,
		`peak RSS ${maxRssMiB.toFixed(1)} MiB > 1024 MiB`,
	);
	samples += 1;

	// 8. Validate GitHub Actions workflows via actionlint if present.
	const wfRes = spawnSync(
		"actionlint",
		[
			path.join(root, ".github", "workflows", "ci.yml"),
			path.join(root, ".github", "workflows", "publish.yml"),
		],
		{ encoding: "utf8" },
	);
	assert.equal(
		wfRes.status,
		0,
		`actionlint failed:\n${wfRes.stdout}\n${wfRes.stderr}`,
	);
	const publishYml = fs.readFileSync(
		path.join(root, ".github", "workflows", "publish.yml"),
		"utf8",
	);
	assert.ok(
		/\$\{\{\s*steps\.pack\.outputs\.tarball\s*\}\}/.test(publishYml),
		"publish.yml must publish the exact verified tarball output",
	);
	samples += 1;

	return {
		samples,
		metrics: {
			tarball_files: tarList.length,
			forbidden_files: forbidden.length,
			tarball_sha256_prefix: sha256.slice(0, 16),
			root_exports: manifest.rootExports.length,
			node_local: process.version,
			node22: node22.version,
			tsc_nodenext_exit: tscRes.status,
			pi_locked: pi111Ver,
			pi_min: piGlobal.version,
			pi_locked_handlers:
				host111.ctxHandlers.length + host111.ffHandlers.length,
			pi_min_handlers: host110.ctxHandlers.length + host110.ffHandlers.length,
			dag_ms: Number(dagMs.toFixed(1)),
			peak_rss_mib: Number(maxRssMiB.toFixed(1)),
			actionlint_exit: wfRes.status,
		},
	};
}
