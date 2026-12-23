import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function run({ root, workDir, manifest }) {
	// 1. Export exact baseline d98ca6f tests into an isolated copy pointing at NEW src/ & package.json.
	const iso = path.join(workDir, "baseline-tests-iso");
	fs.mkdirSync(iso, { recursive: true });
	execFileSync(
		"sh",
		[
			"-c",
			`git -C "$1" archive "$2" tests/ | tar -x -C "$3"`,
			"_",
			root,
			manifest.baselineCommit,
			iso,
		],
		{ stdio: "ignore" },
	);
	fs.symlinkSync(path.join(root, "src"), path.join(iso, "src"));
	fs.symlinkSync(
		path.join(root, "node_modules"),
		path.join(iso, "node_modules"),
	);
	fs.copyFileSync(
		path.join(root, "package.json"),
		path.join(iso, "package.json"),
	);
	fs.copyFileSync(
		path.join(root, "tsconfig.json"),
		path.join(iso, "tsconfig.json"),
	);

	// Verify approved baseline delta records exist in changelog.typ.
	const changelogPath = path.join(
		root,
		"todo",
		"20261223T143435Z-todo",
		"state",
		"changelog.typ",
	);
	const changelog = fs.readFileSync(changelogPath, "utf8");
	const approvedDeltas = ["D03", "D04"];
	for (const id of approvedDeltas) {
		assert.ok(
			changelog.includes(`#delta(id:"${id}"`),
			`Missing approved delta ${id} in state/changelog.typ`,
		);
	}

	// Audit each of the 14 baseline test files individually.
	const approvedDeltaFiles = new Set([
		"tests/epoch_compaction.test.ts", // D03: unknown-provenance thinking retained by default
		"tests/ext_ctx_coexistence.test.ts", // D04: peerDependencies tightened from "*" to ">=1.10.0"
	]);
	let baselinePassFiles = 0;
	let approvedDeltaHits = 0;
	for (const rel of manifest.baselineTestFiles) {
		const res = spawnSync("bun", ["test", rel], {
			cwd: iso,
			encoding: "utf8",
		});
		if (res.status === 0) {
			baselinePassFiles += 1;
		} else if (approvedDeltaFiles.has(rel)) {
			approvedDeltaHits += 1;
		} else {
			assert.fail(
				`Unexpected baseline regression in ${rel}:\n${res.stdout}\n${res.stderr}`,
			);
		}
	}

	// 2. Run full current suite (`bun run check`: lint + dual-graph check:dag + typecheck + test + build + pack).
	const curCheck = spawnSync("bun", ["run", "check"], {
		cwd: root,
		encoding: "utf8",
	});
	assert.equal(
		curCheck.status,
		0,
		`bun run check failed:\n${curCheck.stdout}\n${curCheck.stderr}`,
	);

	return {
		samples: manifest.baselineTestFiles.length + 1,
		metrics: {
			baseline_files_total: manifest.baselineTestFiles.length,
			baseline_unmodified_pass: baselinePassFiles,
			approved_delta_hits: approvedDeltaHits,
			approved_deltas: approvedDeltas,
			current_check_exit: curCheck.status,
		},
	};
}
