import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const spillMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "spill.js")).href
	);
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	let samples = 0;

	// 1. Exclusive write refuses to overwrite existing file.
	const exDir = path.join(workDir, "exclusive");
	fs.mkdirSync(exDir, { mode: 0o700 });
	const target = path.join(exDir, "item.log");
	spillMod.atomicSpillBytes(target, "first", { exclusive: true });
	assert.equal(fs.readFileSync(target, "utf8"), "first");
	let eexist = false;
	try {
		spillMod.atomicSpillBytes(target, "second", { exclusive: true });
	} catch (err) {
		eexist = err?.code === "EEXIST";
	}
	assert.equal(eexist, true, "exclusive write must fail with EEXIST");
	assert.equal(fs.readFileSync(target, "utf8"), "first");
	samples += 1;

	// 2. Concurrent multi-process race on exact same target path: only 1 wins.
	const raceTarget = path.join(exDir, "race.log");
	const spillUrl = pathToFileURL(
		path.join(root, "dist", "core", "spill.js"),
	).href;
	const raceScript = `
import { atomicSpillBytes } from ${JSON.stringify(spillUrl)};
try {
	atomicSpillBytes(${JSON.stringify(raceTarget)}, process.argv[1], { exclusive: true });
	console.log("WIN");
} catch (err) {
	if (err?.code === "EEXIST") console.log("EEXIST");
	else { console.error(err); process.exit(2); }
}
`;
	const raceResults = [];
	const procs = Array.from({ length: 6 }, (_, i) =>
		spawnSync(
			process.execPath,
			["--input-type=module", "-e", raceScript, `writer-${i}`],
			{ encoding: "utf8" },
		),
	);
	for (const p of procs) {
		assert.equal(p.status, 0, p.stderr);
		raceResults.push(p.stdout.trim());
	}
	assert.equal(
		raceResults.filter((r) => r === "WIN").length,
		1,
		`expected exactly 1 exclusive winner, got ${JSON.stringify(raceResults)}`,
	);
	samples += raceResults.length;

	// 3. Quota enforcement: exceeding quota preserves raw text and leaves 0 orphan files.
	const qDir = path.join(workDir, "quota");
	const big = "x".repeat(8000);
	const first = spillMod.buildCtxPtrRecord({
		rawData: big,
		turnIndex: 1,
		callId: "c1",
		spillDir: qDir,
		sessionId: "s_quota",
		estTok: 3000,
		gzRatio: 0.1,
		uniqLineRatio: 0.1,
		entropy: 0.1,
		sessionQuotaBytes: 10_000,
	});
	assert.equal(first.status, "written");
	const second = spillMod.buildCtxPtrRecord({
		rawData: big,
		turnIndex: 2,
		callId: "c2",
		spillDir: qDir,
		sessionId: "s_quota",
		estTok: 3000,
		gzRatio: 0.1,
		uniqLineRatio: 0.1,
		entropy: 0.1,
		sessionQuotaBytes: 10_000,
	});
	assert.equal(second.status, "failed");
	assert.equal(second.writtenHostPath, null);
	assert.ok(first.writtenHostPath && fs.existsSync(first.writtenHostPath));
	samples += 2;

	// 4. Read-only dir preserves raw output via admitToolOutput.
	const roDir = path.join(workDir, "readonly");
	fs.mkdirSync(roDir, { mode: 0o500 });
	try {
		const rawText = "A".repeat(12_000);
		const admRes = admMod.admitToolOutput({
			rawText,
			turnIndex: 1,
			callId: "ro1",
			spillDir: roDir,
			sessionId: "s_ro",
			policy: cfgMod.deriveCtxPolicy({ contextWindow: 8192 }),
			occupancy: 0.9,
		});
		// Root in some CI environments can bypass 0500, so check honestly.
		if (process.getuid?.() !== 0) {
			assert.equal(admRes.spillFailed, true);
			assert.equal(admRes.text, rawText);
			assert.equal(admRes.writtenHostPath, null);
		}
		samples += 1;
	} finally {
		fs.chmodSync(roDir, 0o700);
	}

	// 5. No leftover .tmp-* files after operations.
	const walkTmp = (dir) => {
		let count = 0;
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) count += walkTmp(full);
			else if (e.name.includes(".tmp-")) count += 1;
		}
		return count;
	};
	assert.equal(walkTmp(workDir), 0, "leftover .tmp- files detected");

	// 6. Active pointer is preserved when a sibling write fails.
	assert.equal(fs.readFileSync(first.writtenHostPath, "utf8"), big);
	samples += 1;

	return {
		samples,
		metrics: {
			exclusive_race_writers: raceResults.length,
			exclusive_winners: 1,
			quota_preserved_active: true,
			tmp_leaks: 0,
		},
	};
}
