import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	const { executeCodemode } = await import(
		pathToFileURL(
			path.join(
				root,
				"node_modules",
				"@earendil-works",
				"pi-coding-agent",
				"dist",
				"extensions",
				"codemode",
				"execute.js",
			),
		).href
	);
	const spillDir = path.join(workDir, "sum-spill");
	let samples = 0;

	// 1. Real QuickJS 50ms timeout with 0 calls MUST produce a non-null summary with completed_calls: [].
	const cm = await executeCodemode("cm-zero", {
		code: '// @options: {"timeout_ms":50}\nfor(let i=0;i<1e8;i++){}',
	});
	const body = cm.content.map((b) => b.text).join("\n");
	assert.equal(cm.details.calls.length, 0);
	const sumZero = wdMod
		.guardCodemodeCall()
		.summarizeTimeout(cm.details, body, cm.isError);
	assert.ok(sumZero !== null, "zero-call QuickJS timeout must emit summary");
	const parsedZero = JSON.parse(sumZero);
	assert.deepEqual(parsedZero.completed_calls, []);
	assert.equal(parsedZero.total_calls, 0);
	assert.equal(parsedZero.omitted_calls, 0);
	assert.equal(parsedZero.script_timeout_ms, 50);
	samples += 1;

	// 2. 301 calls -> lossless calls_ptr deepStrictEqual readback.
	const calls = Array.from({ length: 301 }, (_, i) => ({
		id: `c-${i}`,
		name: "read",
		status: i === 300 ? "cancelled" : "ok",
		durationMs: i * 1.5,
	}));
	const s301 = wdMod.formatCodemodeSummary({ calls }, 500, {
		spillDir,
		sessionId: "s_301",
		maxBytes: 2048,
	});
	const p301 = JSON.parse(s301);
	assert.equal(p301.total_calls, 301);
	assert.equal(p301.completed_calls.length + p301.omitted_calls, 301);
	assert.ok(p301.calls_ptr);
	assert.deepEqual(JSON.parse(fs.readFileSync(p301.calls_ptr, "utf8")), calls);
	samples += 1;

	// 3. Tiny maxBytes=256 sets calls_archived: false and leaves 0 leaked spill files.
	const minDir = path.join(workDir, "sum-min");
	const sMin = wdMod.formatCodemodeSummary({ calls }, 500, {
		spillDir: minDir,
		sessionId: "q".repeat(40),
		callId: "q".repeat(40),
		maxBytes: 256,
	});
	assert.ok(sMin && Buffer.byteLength(sMin, "utf8") <= 256);
	const pMin = JSON.parse(sMin);
	assert.equal(pMin.calls_ptr, undefined);
	assert.equal(pMin.calls_archived, false);
	assert.equal(
		fs.existsSync(path.join(minDir, "q".repeat(40)))
			? fs.readdirSync(path.join(minDir, "q".repeat(40))).length
			: 0,
		0,
	);
	samples += 1;

	// 4. Unknown timeout omits script_timeout_ms (never fabricates 90000).
	const sUnk = wdMod.formatCodemodeSummary(
		{ calls: [{ id: "1", name: "bash", status: "ok" }] },
		undefined,
		{},
	);
	assert.equal(JSON.parse(sUnk).script_timeout_ms, undefined);
	samples += 1;

	// 5. Queue timeout distinguished from execution timeout.
	const qDet = wdMod.detectCodemodeTimeoutText(
		"Script failed\nWall time 5.2 seconds\nOutput:\nScript error:\nScript timed out: Execution timed out after 5000 ms while waiting for a free codemode worker",
	);
	assert.equal(qDet.timedOut, true);
	assert.equal(qDet.timeoutStage, "queue");
	assert.equal(qDet.observedWallMs, 5200);
	assert.equal(qDet.timeoutMs, 5000);
	samples += 1;

	// 6. Ordinary script error printing "Script timed out" is NOT classified as timeout.
	const ordDet = wdMod.detectCodemodeTimeoutText(
		"Script failed\nWall time 0.1 seconds\nOutput:\nScript timed out\nScript error:\nError: boom",
	);
	assert.equal(ordDet.timedOut, false);
	samples += 1;

	return {
		samples,
		metrics: {
			zero_call_summary_ok: true,
			calls_301_lossless: true,
			unarchived_flagged: true,
			no_fabricated_90000: true,
			queue_stage_detected: true,
		},
	};
}
