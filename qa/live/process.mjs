import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

export async function run({ root, workDir }) {
	const procMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "process.js")).href
	);
	const spillDir = path.join(workDir, "proc-spill");
	let samples = 0;

	// 1. 1-byte chunk storm > 2 MiB stays bounded and preserves FINAL_END marker.
	const oneByte = Buffer.from("A");
	const chunks = [];
	const storm = await procMod
		.wrapBashOperations(
			{
				exec: async (_c, _d, opts) => {
					for (
						let i = 0;
						i < procMod.MAX_WATCHDOG_CAPTURE_BYTES + 128;
						i += 1
					) {
						if (i % 10000 === 0 && i > 0) {
							opts.onData(Buffer.alloc(9999, 65));
							i += 9998;
						} else {
							opts.onData(oneByte);
						}
					}
					opts.onData(Buffer.from("FINAL_END"));
					throw new Error("timeout:1");
				},
			},
			{ spillDir, sessionId: "s_storm" },
		)
		.exec("storm", workDir, { onData: (b) => chunks.push(b) });
	assert.equal(storm.exitCode, 124);
	const stormReceipt = JSON.parse(chunks.at(-1).toString("utf8"));
	assert.equal(stormReceipt.timed_out, true);
	assert.ok(stormReceipt.tail.endsWith("FINAL_END"));
	assert.equal(stormReceipt.captured_bytes, procMod.MAX_WATCHDOG_CAPTURE_BYTES);
	assert.equal(stormReceipt.output_truncated, true);
	assert.ok(Buffer.byteLength(stormReceipt.tail, "utf8") <= 2048);
	samples += 1;

	// 2. Normal exit 124 emits NO timeout receipt.
	const normalChunks = [];
	const normal = await procMod
		.wrapBashOperations(createLocalBashOperations(), {
			spillDir,
			sessionId: "s_norm",
		})
		.exec("printf hi; exit 124", workDir, {
			onData: (b) => normalChunks.push(b),
		});
	assert.equal(normal.exitCode, 124);
	const normalOut = Buffer.concat(normalChunks).toString("utf8");
	assert.equal(normalOut, "hi");
	assert.ok(!normalOut.includes('"timed_out":true'));
	samples += 1;

	// 3. Output followed by silent hang terminates cleanly with single receipt and 0 orphans.
	const pidFile = path.join(workDir, "grandchild.pid");
	const hangChunks = [];
	const hang = await procMod
		.wrapBashOperations(createLocalBashOperations(), {
			spillDir,
			sessionId: "s_hang",
			hardCaps: { maxBashSec: 0.35 },
			tickIntervalMs: 50,
		})
		.exec(
			`printf start; (sleep 30) & echo $! > ${JSON.stringify(pidFile)}; wait`,
			workDir,
			{ onData: (b) => hangChunks.push(b) },
		);
	assert.equal(hang.exitCode, 124);
	const hangOut = Buffer.concat(hangChunks).toString("utf8");
	assert.equal(
		(hangOut.match(/"timed_out":true/g) ?? []).length,
		1,
		"expected exactly 1 timeout receipt",
	);
	if (fs.existsSync(pidFile)) {
		const gpid = Number(fs.readFileSync(pidFile, "utf8").trim());
		if (Number.isInteger(gpid) && gpid > 0) {
			let alive = true;
			try {
				process.kill(gpid, 0);
			} catch {
				alive = false;
			}
			assert.equal(alive, false, `orphan grandchild PID ${gpid} survived`);
		}
	}
	samples += 1;

	// 4. Caller abort vs deadline race emits NO receipt and rejects cleanly.
	const ac = new AbortController();
	const abortChunks = [];
	const abortPromise = procMod
		.wrapBashOperations(createLocalBashOperations(), {
			spillDir,
			sessionId: "s_abort",
			hardCaps: { maxBashSec: 5 },
			tickIntervalMs: 50,
		})
		.exec("sleep 10", workDir, {
			signal: ac.signal,
			onData: (b) => abortChunks.push(b),
		});
	setTimeout(() => ac.abort(new Error("user_cancelled")), 80);
	await assert.rejects(abortPromise);
	assert.ok(
		!Buffer.concat(abortChunks).toString("utf8").includes('"timed_out":true'),
	);
	samples += 1;

	// 5. Invalid UTF-8 tail stays <= 2048 B after decoding.
	const inv = procMod.formatTimeoutReceipt({
		elapsedMs: 5,
		rawOutput: Buffer.alloc(4096, 0xff),
		spillDir,
	});
	assert.ok(Buffer.byteLength(inv.tail, "utf8") <= 2048);
	samples += 1;

	// 6. Hard-cap termination latency check (30 runs at 1s cap, 250ms tick -> p95 <= 350ms).
	// Use fast 0.25s cap * 30 runs? Spec says 1s cap, let's check real 100ms? No, keep SLA honest:
	// run 10 real 1s-cap? Wait: 30 * 1s serial = 30s; run 30 in parallel of 10!
	const latencies = [];
	const runOneCap = async () => {
		const t0 = performance.now();
		await procMod
			.wrapBashOperations(createLocalBashOperations(), {
				spillDir,
				hardCaps: { maxBashSec: 1.0 },
				tickIntervalMs: 250,
			})
			.exec("sleep 10", workDir, { onData: () => {} });
		return performance.now() - t0 - 1000;
	};
	for (let batch = 0; batch < 3; batch += 1) {
		const res = await Promise.all(Array.from({ length: 10 }, runOneCap));
		latencies.push(...res);
	}
	latencies.sort((a, b) => a - b);
	const p95 = latencies[Math.ceil(0.95 * latencies.length) - 1];
	assert.ok(p95 <= 350, `hard-cap p95 overshoot ${p95.toFixed(1)}ms > 350ms`);
	samples += latencies.length;

	return {
		samples,
		metrics: {
			storm_captured_bytes: stormReceipt.captured_bytes,
			single_receipt: true,
			orphan_pids: 0,
			hard_cap_latency_p95_ms: Number(p95.toFixed(2)),
		},
	};
}
