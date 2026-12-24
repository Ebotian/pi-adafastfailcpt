import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function run({ root, workDir }) {
	const home = os.homedir();
	const harborBridge = path.join(
		home,
		"pi-ctf",
		"extensions",
		"core",
		"harbor_bridge.ts",
	);
	const codemodeRepo = path.join(home, "codemode");
	const wheelsDir = path.join(home, "pi-ctf", ".tool-cache", "wheels");
	assert.ok(fs.existsSync(harborBridge), "missing harbor_bridge.ts");
	assert.ok(fs.existsSync(codemodeRepo), "missing codemode repo");
	assert.ok(fs.existsSync(wheelsDir), "missing offline wheels cache");

	let samples = 0;

	// 1. Offline wheel capability manifest verification (no auto-install, no repeated prompts).
	const wheelFiles = fs
		.readdirSync(wheelsDir)
		.filter((f) => f.endsWith(".whl"));
	assert.ok(wheelFiles.length > 0, "offline wheels cache must be non-empty");
	const wheelNames = new Set(
		wheelFiles.map((f) => f.split("-")[0].toLowerCase().replace(/_/g, "-")),
	);
	assert.ok(wheelNames.has("pycryptodome") || wheelNames.has("requests"));
	samples += 1;

	// 2. Load real harbor_bridge.ts against our built pi-adafastfailcpt package in an isolated dir.
	const isoDir = path.join(workDir, "harbor-iso");
	const nmDir = path.join(isoDir, "node_modules");
	fs.mkdirSync(nmDir, { recursive: true });
	fs.symlinkSync(root, path.join(nmDir, "pi-adafastfailcpt"));
	const localHarborBridge = path.join(isoDir, "harbor_bridge.ts");
	fs.copyFileSync(harborBridge, localHarborBridge);
	fs.writeFileSync(
		path.join(isoDir, "package.json"),
		JSON.stringify({ name: "harbor-iso", private: true, type: "module" }),
		"utf8",
	);
	const harborCheckScript = `
import assert from "node:assert/strict";
import { mountHarborCtxSnr, buildHarborCtfConfig, createHarborBashGuard } from ${JSON.stringify(localHarborBridge)};
const cfg = buildHarborCtfConfig({ trialTimeoutSec: 1080 });
assert.equal(cfg.assistMode, "legacy");
assert.equal(cfg.hardCaps.sessionDeadlineSec, 1080);
const guard = createHarborBashGuard({});
assert.ok(guard.clampBashTimeoutSec(999) === 180);
const handlers = new Map();
const api = {
  on: (ev, fn) => { const l = handlers.get(ev) ?? []; l.push(fn); handlers.set(ev, l); },
  registerFlag: () => {},
  getFlag: (name) => name === "ctx-assist-mode" ? "assist" : undefined,
  appendEntry: () => {},
};
const state = mountHarborCtxSnr(api, {
  model: { provider: "llama.cpp", id: "local", contextWindow: 262144 },
  trialTimeoutSec: 1080,
});
assert.equal(state.config.assistMode, "assist");
let posOut;
for (const fn of handlers.get("tool_result") ?? []) {
  posOut = fn({
    toolName: "codemode",
    toolCallId: "hb_pos",
    content: [{ type: "text", text: "" }],
    details: { calls: [{ readOnly: true, passthroughAllowed: true, status: "ok", output: "HARBOR_PASSTHROUGH_OK" }] },
  }, { model: { provider: "llama.cpp", id: "local", contextWindow: 262144 } });
}
assert.equal(posOut.content[0].text, "HARBOR_PASSTHROUGH_OK");
let negOut;
for (const fn of handlers.get("tool_result") ?? []) {
  negOut = fn({
    toolName: "codemode",
    toolCallId: "hb_neg",
    content: [{ type: "text", text: "" }],
    details: { outputSuppressed: true, calls: [{ readOnly: true, passthroughAllowed: true, status: "ok", output: "SECRET" }] },
  }, { model: { provider: "llama.cpp", id: "local", contextWindow: 262144 } });
}
assert.equal(negOut, undefined);
console.log(JSON.stringify({ ok: true, wheelsHint: ${wheelFiles.length} }));
`;
	const hbFile = path.join(isoDir, "check-harbor.ts");
	fs.writeFileSync(hbFile, harborCheckScript, "utf8");
	const hbRes = spawnSync("bun", [hbFile], { cwd: isoDir, encoding: "utf8" });
	assert.equal(
		hbRes.status,
		0,
		`harbor_bridge check failed:\n${hbRes.stdout}\n${hbRes.stderr}`,
	);
	assert.equal(JSON.parse(hbRes.stdout.trim()).ok, true);
	samples += 2;

	// 3. Test BOTH published codemode (af02a55) and candidate codemode gate on benign W203/W204 vs mixed E+W.
	const pubDir = path.join(workDir, "codemode-pub");
	fs.mkdirSync(pubDir, { recursive: true });
	execFileSync(
		"sh",
		[
			"-c",
			`git -C "$1" archive af02a55 | tar -x -C "$2"`,
			"_",
			codemodeRepo,
			pubDir,
		],
		{ stdio: "ignore" },
	);
	fs.symlinkSync(
		path.join(codemodeRepo, "node_modules"),
		path.join(pubDir, "node_modules"),
	);

	const gateCheckScript = `
import assert from "node:assert/strict";
import { evaluateParsedPiPayload as evalPub } from ${JSON.stringify(path.join(pubDir, "src/cli/hooks/pi/evaluate.ts"))};
import { evaluateParsedPiPayload as evalCand } from ${JSON.stringify(path.join(codemodeRepo, "src/cli/hooks/pi/evaluate.ts"))};

const benignW203 = {
  id: "w203",
  cwd: ${JSON.stringify(workDir)},
  toolName: "codemode",
  input: { code: 'const r = await tools.bash({ command: "grep -rn foo ." }); return r.output;' },
  policy: { toolGate: "off", autofix: "on" },
};
const benignW204 = {
  id: "w204",
  cwd: ${JSON.stringify(workDir)},
  toolName: "codemode",
  input: { code: 'const r = await tools.bash({ command: "find . -name *.ts" }); return r.output;' },
  policy: { toolGate: "off", autofix: "on" },
};
const mixedEW = {
  id: "ew",
  cwd: ${JSON.stringify(workDir)},
  toolName: "codemode",
  input: { code: 'const r = await tools.bash({ command: "sleep 5 && grep foo ." }); return r.output;' },
  policy: { toolGate: "off", autofix: "on" },
};
const strictW203 = { ...benignW203, id: "strict", policy: { toolGate: "strict", autofix: "off" } };

// Published af02a55 exhibits W203/W204 regression when toolGate=off & autofix=on.
const pubW203 = evalPub(benignW203);
assert.equal(pubW203.decision, "deny");
assert.ok(pubW203.reason.includes("W203"));

// Candidate gate allows benign W203/W204 once without rewriting/re-blocking, denies mixed E+W, and denies strict W203.
assert.equal(evalCand(benignW203).decision, "allow");
assert.equal(evalCand(benignW204).decision, "allow");
const candMix = evalCand(mixedEW);
assert.equal(candMix.decision, "deny");
assert.ok(candMix.reason.includes("E101"));
assert.equal(evalCand(strictW203).decision, "deny");

console.log(JSON.stringify({
  published_w203: pubW203.decision,
  candidate_w203: "allow",
  candidate_w204: "allow",
  candidate_mixed_ew: candMix.decision,
}));
`;
	const gateFile = path.join(workDir, "check-codemode-gate.ts");
	fs.writeFileSync(gateFile, gateCheckScript, "utf8");
	const gateRes = spawnSync("bun", [gateFile], {
		cwd: workDir,
		encoding: "utf8",
	});
	assert.equal(
		gateRes.status,
		0,
		`codemode gate check failed:\n${gateRes.stdout}\n${gateRes.stderr}`,
	);
	const gateOut = JSON.parse(gateRes.stdout.trim());
	samples += 5;

	// Also invoke compiled dist/cm hook pi binary directly on benign W203 & mixed E+W.
	const cmBin = path.join(codemodeRepo, "dist", "cm");
	if (fs.existsSync(cmBin)) {
		const binW203 = spawnSync(cmBin, ["hook", "pi"], {
			input: JSON.stringify({
				id: "bin1",
				cwd: workDir,
				toolName: "codemode",
				input: {
					code: 'const r = await tools.bash({ command: "grep -rn foo ." }); return r.output;',
				},
				policy: { toolGate: "off", autofix: "on" },
			}),
			encoding: "utf8",
		});
		assert.equal(binW203.status, 0, binW203.stderr);
		assert.equal(JSON.parse(binW203.stdout.trim()).decision, "allow");

		const binMixed = spawnSync(cmBin, ["hook", "pi"], {
			input: JSON.stringify({
				id: "bin2",
				cwd: workDir,
				toolName: "codemode",
				input: {
					code: 'const r = await tools.bash({ command: "sleep 5 && grep foo ." }); return r.output;',
				},
				policy: { toolGate: "off", autofix: "on" },
			}),
			encoding: "utf8",
		});
		assert.equal(binMixed.status, 0, binMixed.stderr);
		assert.equal(JSON.parse(binMixed.stdout.trim()).decision, "deny");
		samples += 2;
	}

	return {
		samples,
		metrics: {
			offline_wheels: wheelFiles.length,
			harbor_bridge_loaded: true,
			...gateOut,
			cm_bin_verified: fs.existsSync(cmBin),
		},
	};
}
