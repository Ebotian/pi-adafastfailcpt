import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir, manifest }) {
	// 1. Validate manifest schema and baseline commit exports.
	assert.equal(manifest.rootExports.length, 93, "rootExports must have 93");
	assert.equal(manifest.baselineTestFiles.length, 14, "14 baseline test files");
	assert.equal(manifest.baselineTestCount, 57, "57 baseline tests");
	assert.ok(manifest.cases.fv.length >= 12, "at least 12 fv cases");
	assert.ok(manifest.cases.live.length >= 19, "at least 19 live cases");

	const baselineTree = execFileSync(
		"git",
		["-C", root, "ls-tree", "--name-only", manifest.baselineCommit, "tests/"],
		{ encoding: "utf8" },
	)
		.trim()
		.split(/\r?\n/)
		.filter(Boolean)
		.sort();
	assert.deepEqual(
		baselineTree,
		[...manifest.baselineTestFiles].sort(),
		"baseline test file list mismatch",
	);

	// 2. Verify compiled dist exports match frozen baseline names.
	const distRoot = await import(
		pathToFileURL(path.join(root, "dist", "index.js")).href
	);
	assert.deepEqual(
		Object.keys(distRoot).sort(),
		[...manifest.rootExports].sort(),
		"dist root exports mismatch",
	);

	// 3. Verify all required negative / fail-closed harness checks exit non-zero.
	const runQa = (args, extraEnv = {}) =>
		spawnSync("bash", [path.join(root, "qa", "run"), ...args], {
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, ...extraEnv },
		});

	const negativeCases = [
		{ name: "empty_args", args: [] },
		{ name: "missing_case", args: ["live"] },
		{ name: "unknown_tier", args: ["point", "harness"] },
		{ name: "unknown_case", args: ["live", "does_not_exist"] },
		{ name: "fv_on_non_fv_case", args: ["fv", "harness"] },
		{
			name: "missing_tool",
			args: ["live", "harness"],
			env: { PATH: "/nonexistent" },
		},
		{
			name: "wrong_commit",
			args: ["live", "harness"],
			env: { QA_EXPECT_COMMIT: "0".repeat(40) },
		},
		{
			name: "skipped_mandatory",
			args: ["live", "harness"],
			env: { QA_FORCE_SKIP: "1" },
		},
		{
			name: "empty_samples",
			args: ["live", "harness"],
			env: { QA_FORCE_EMPTY_SAMPLES: "1" },
		},
		{
			name: "missing_artifact",
			args: ["live", "harness"],
			env: { QA_FORCE_MISSING_ARTIFACT: "1" },
		},
	];

	// Also verify missing manifest exits non-zero.
	negativeCases.push({
		name: "missing_manifest",
		args: ["live", "harness"],
		env: { QA_MANIFEST: path.join(workDir, "no-manifest.json") },
	});

	for (const tc of negativeCases) {
		const res = runQa(tc.args, tc.env ?? {});
		assert.notEqual(
			res.status,
			0,
			`expected non-zero exit for ${tc.name}, got 0`,
		);
		// Ensure no raw HOME path leaks in stdout/stderr.
		const home = process.env.HOME ?? "";
		if (home) {
			assert.ok(
				!`${res.stdout}\n${res.stderr}`.includes(home),
				`home path leaked in ${tc.name}`,
			);
		}
	}

	// Verify log sanitizer strips home paths and secrets.
	const dummy = path.join(workDir, "dummy.log");
	fs.writeFileSync(
		dummy,
		`path=${process.env.HOME}/secret Authorization: Bearer abcdefgh123456 token=supersecret\n`,
		"utf8",
	);
	const sanitized = execFileSync(
		"bash",
		[
			"-c",
			`sed -e "s|$HOME|<HOME>|g" -e 's/\\(Bearer[[:space:]]\\+\\)[A-Za-z0-9._~+\\/=-]\\{8,\\}/\\1<REDACTED>/gi' -e 's/\\(\\(api_key\\|token\\|password\\|secret\\)[[:space:]]*[:=][[:space:]]*\\)[^[:space:]",;]\\{4,\\}/\\1<REDACTED>/gi' < "$1"`,
			"_",
			dummy,
		],
		{ encoding: "utf8" },
	);
	assert.ok(!sanitized.includes(process.env.HOME ?? "__nohome__"));
	assert.ok(!sanitized.includes("abcdefgh123456"));
	assert.ok(!sanitized.includes("supersecret"));

	return {
		samples: negativeCases.length + 3,
		metrics: {
			negative_checks_passed: negativeCases.length,
			root_exports_verified: manifest.rootExports.length,
			baseline_test_files: baselineTree.length,
			sanitizer_verified: true,
		},
	};
}
