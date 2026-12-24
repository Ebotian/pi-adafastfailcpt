import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir, manifest, manifestPath }) {
	const pkgMod = await import(
		pathToFileURL(path.join(root, "qa", "live", "package.mjs")).href
	);
	const graphsMod = await import(
		pathToFileURL(path.join(root, "qa", "live", "graphs.mjs")).href
	);
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	const epochMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "epoch.js")).href
	);

	let samples = 0;

	// 1. Package & dual Pi host matrix (Pi 1.10.0 + Pi 1.11.0 + Node22 + Bun + tsc NodeNext).
	const pkgRes = await pkgMod.run({
		root,
		workDir: path.join(workDir, "pkg"),
		manifest,
		manifestPath,
	});
	samples += pkgRes.samples;

	// 2. Strict dual-DAG + 10 negative controls.
	const graphRes = await graphsMod.run({
		root,
		workDir: path.join(workDir, "graphs"),
	});
	samples += graphRes.samples;

	// 3. Full repo check (lint + check:dag + typecheck + baseline 14 + new tests + pack dry-run).
	const chk = spawnSync("bun", ["run", "check"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(
		chk.status,
		0,
		`bun run check failed:\n${chk.stdout}\n${chk.stderr}`,
	);
	samples += 1;

	// 4. Zero new runtime dependencies, exact 93 root exports, legacy fallback on unset/invalid assistMode.
	const pkgJson = JSON.parse(
		fs.readFileSync(path.join(root, "package.json"), "utf8"),
	);
	assert.equal(pkgJson.dependencies, undefined);
	assert.equal(manifest.rootExports.length, 93);
	assert.equal(cfgMod.resolveRuntimeConfig({}).assistMode, "legacy");
	assert.equal(
		cfgMod.resolveRuntimeConfig({ assistMode: "invalid" }).assistMode,
		"legacy",
	);
	// Legacy evaluateNlWrapup signature without new options matches 0.3.0.
	const leg = epochMod.evaluateNlWrapup({
		state: { phase: "ACTIVE", incidentRecoveries: 0 },
		message: {
			role: "assistant",
			stopReason: "length",
			content: [{ type: "toolCall", name: "codemode", arguments: {} }],
		},
		nowMs: 1000,
	});
	assert.equal(leg.entries[0].content, epochMod.NL_LENGTH_CUE);
	samples += 3;

	return {
		samples,
		metrics: {
			pi_locked: pkgRes.metrics.pi_locked,
			pi_min: pkgRes.metrics.pi_min,
			dag_negative_controls: graphRes.metrics.negative_controls_passed,
			root_exports: manifest.rootExports.length,
			runtime_dependencies: 0,
			legacy_default_verified: true,
		},
	};
}
