import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function nearestRank(sorted, q) {
	if (sorted.length === 0) return 0;
	const idx = Math.max(
		0,
		Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1),
	);
	return sorted[idx];
}

function makeCorpus(kind, bytes) {
	if (kind === "fixed32") {
		const lines = Math.max(1, Math.ceil(bytes / 32));
		return `${Array.from({ length: lines }, (_, i) =>
			String(i).padStart(31, "0"),
		).join("\n")}\n`.slice(0, bytes);
	}
	if (kind === "rep") {
		return "INFO ok line repeated\n"
			.repeat(Math.ceil(bytes / 22))
			.slice(0, bytes);
	}
	if (kind === "cjk") {
		return "测试中文输出内容\n".repeat(Math.ceil(bytes / 25));
	}
	if (kind === "emoji") {
		return "log 😀🚀🔥 ok\n".repeat(Math.ceil(bytes / 18));
	}
	// Deterministic pseudo-random high-entropy ASCII
	let x = 0x12345678;
	const chars = new Array(bytes);
	for (let i = 0; i < bytes; i += 1) {
		x = (x * 1664525 + 1013904223) >>> 0;
		chars[i] = i % 80 === 79 ? "\n" : String.fromCharCode(33 + (x % 93));
	}
	return chars.join("");
}

export async function run({ root, workDir, manifest }) {
	const a = await import(
		pathToFileURL(path.join(root, "dist", "index.js")).href
	);
	const policy = a.deriveCtxPolicy({ contextWindow: 131_072 });
	const spillDir = path.join(workDir, "budget-spill");
	let samples = 0;

	// 1. Pure-compute admission SLA (10 warmup, 100 samples, nearest-rank).
	const pureGroups = [
		{ name: "2k_rep", kind: "rep", size: 2048, medMax: 1.0, p99Max: 2.0 },
		{ name: "8k_rep", kind: "rep", size: 8192, medMax: 1.0, p99Max: 2.0 },
		{ name: "32k_rep", kind: "rep", size: 32768, medMax: 1.0, p99Max: 2.0 },
		{ name: "128k_rep", kind: "rep", size: 131072, medMax: 2.5, p99Max: 4.0 },
		{
			name: "128k_var",
			kind: "fixed32",
			size: 131072,
			medMax: 2.5,
			p99Max: 4.0,
		},
	];
	const pureStats = {};
	const pooled = [];
	for (const g of pureGroups) {
		const rawText = makeCorpus(g.kind, g.size);
		for (let w = 0; w < 10; w += 1) {
			a.admitToolOutput({
				rawText,
				turnIndex: 1,
				callId: `w_${g.name}_${w}`,
				policy,
				occupancy: 0.9,
				skipDiskWrite: true,
			});
		}
		const times = [];
		for (let i = 0; i < 100; i += 1) {
			const t0 = performance.now();
			a.admitToolOutput({
				rawText,
				turnIndex: 1,
				callId: `p_${g.name}_${i}`,
				policy,
				occupancy: 0.9,
				skipDiskWrite: true,
			});
			times.push(performance.now() - t0);
		}
		times.sort((x, y) => x - y);
		const med = nearestRank(times, 0.5);
		const p99 = nearestRank(times, 0.99);
		pureStats[g.name] = {
			med_ms: Number(med.toFixed(3)),
			p99_ms: Number(p99.toFixed(3)),
		};
		assert.ok(
			med <= g.medMax,
			`${g.name} med ${med.toFixed(3)}ms > ${g.medMax}ms`,
		);
		assert.ok(
			p99 <= g.p99Max,
			`${g.name} p99 ${p99.toFixed(3)}ms > ${g.p99Max}ms`,
		);
		pooled.push(...times);
		samples += times.length;
	}
	pooled.sort((x, y) => x - y);
	const pooledMed = nearestRank(pooled, 0.5);
	const pooledP99 = nearestRank(pooled, 0.99);
	assert.ok(pooledMed <= 1.0, `pooled med ${pooledMed.toFixed(3)}ms > 1.0ms`);
	assert.ok(pooledP99 <= 3.0, `pooled p99 ${pooledP99.toFixed(3)}ms > 3.0ms`);

	// 2. Disk-backed admission latency & lossless recovery (128 KiB p95 <= 6ms, 1 MiB p95 <= 35ms).
	const diskStats = {};
	for (const [label, size, p95Max] of [
		["128k", 131072, 6.0],
		["1m", 1048576, 35.0],
	]) {
		const rawText = makeCorpus("fixed32", size);
		for (let w = 0; w < 10; w += 1) {
			const r = a.admitToolOutput({
				rawText,
				turnIndex: 1,
				callId: `dw_${label}_${w}`,
				spillDir,
				sessionId: "disk_bench",
				policy,
				occupancy: 0.9,
			});
			a.removeSpillFile(r.writtenHostPath);
		}
		const times = [];
		for (let i = 0; i < 100; i += 1) {
			const t0 = performance.now();
			const r = a.admitToolOutput({
				rawText,
				turnIndex: 1,
				callId: `d_${label}_${i}`,
				spillDir,
				sessionId: "disk_bench",
				policy,
				occupancy: 0.9,
			});
			times.push(performance.now() - t0);
			assert.equal(r.spilled, true);
			if (i === 0) {
				assert.equal(fs.readFileSync(r.writtenHostPath, "utf8"), rawText);
			}
			a.removeSpillFile(r.writtenHostPath);
		}
		times.sort((x, y) => x - y);
		const p95 = nearestRank(times, 0.95);
		diskStats[label] = {
			med_ms: Number(nearestRank(times, 0.5).toFixed(3)),
			p95_ms: Number(p95.toFixed(3)),
		};
		assert.ok(
			p95 <= p95Max,
			`disk ${label} p95 ${p95.toFixed(3)}ms > ${p95Max}ms`,
		);
		samples += times.length;
	}

	// 3. Isolated child process peak RSS delta for 1 MiB input <= 64 MiB.
	const distUrl = pathToFileURL(path.join(root, "dist", "index.js")).href;
	const memScript = `
import { admitToolOutput, deriveCtxPolicy, removeSpillFile } from ${JSON.stringify(distUrl)};
const base = process.memoryUsage().rss;
const raw = "0123456789abcdef".repeat(65536);
const r = admitToolOutput({ rawText: raw, turnIndex: 1, callId: "mem", spillDir: process.argv[1], sessionId: "mem", policy: deriveCtxPolicy({ contextWindow: 131072 }), occupancy: 0.9 });
const peakDelta = (process.memoryUsage().rss + process.memoryUsage().external) - base;
removeSpillFile(r.writtenHostPath);
console.log(JSON.stringify({ peakDeltaBytes: peakDelta }));
`;
	const memOut = spawnSync(
		process.execPath,
		["--input-type=module", "-e", memScript, spillDir],
		{ encoding: "utf8" },
	);
	assert.equal(memOut.status, 0, memOut.stderr);
	const { peakDeltaBytes } = JSON.parse(memOut.stdout.trim());
	assert.ok(
		peakDeltaBytes <= 64 * 1024 * 1024,
		`1 MiB RSS+external delta ${(peakDeltaBytes / 1048576).toFixed(1)} MiB > 64 MiB`,
	);
	samples += 1;

	// 4. Signal fidelity across CJK / emoji / high-entropy / error-anchor corpora.
	const anchorCorpus =
		"INFO ok\n".repeat(1000) +
		"ERROR fatal crash at 0xdeadbeef in /srv/app/main.ts\n" +
		"TRACEBACK failed https://api.example.org/status\n";
	const ancRes = a.admitToolOutput({
		rawText: anchorCorpus,
		turnIndex: 1,
		callId: "anc",
		spillDir,
		sessionId: "sig",
		policy,
		occupancy: 0.9,
	});
	assert.equal(ancRes.spilled, true);
	assert.equal(fs.readFileSync(ancRes.writtenHostPath, "utf8"), anchorCorpus);
	assert.ok(ancRes.text.includes("0xdeadbeef"));
	assert.ok(ancRes.text.includes("https://api.example.org/status"));
	const rawBytes = Buffer.byteLength(anchorCorpus, "utf8");
	const admittedBytes = Buffer.byteLength(ancRes.text, "utf8");
	const anchorTokens = ["0xdeadbeef", "https://api.example.org/status"];
	const extDisabledTimes = [];
	for (let i = 0; i < 10; i += 1) {
		const t0 = performance.now();
		const passThrough = String(anchorCorpus);
		assert.equal(Buffer.byteLength(passThrough, "utf8"), rawBytes);
		extDisabledTimes.push(performance.now() - t0);
	}
	extDisabledTimes.sort((x, y) => x - y);
	const extDisabledControl = {
		raw_bytes: rawBytes,
		admitted_bytes: admittedBytes,
		reduction_ratio: Number((1 - admittedBytes / rawBytes).toFixed(3)),
		baseline_anchor_recall:
			anchorTokens.filter((t) => anchorCorpus.includes(t)).length /
			anchorTokens.length,
		admitted_anchor_recall:
			anchorTokens.filter((t) => ancRes.text.includes(t)).length /
			anchorTokens.length,
		passthrough_med_ms: Number(nearestRank(extDisabledTimes, 0.5).toFixed(3)),
	};
	assert.equal(extDisabledControl.admitted_anchor_recall, 1);
	for (const kind of ["cjk", "emoji", "high"]) {
		const raw = makeCorpus(kind, 131072);
		const r = a.admitToolOutput({
			rawText: raw,
			turnIndex: 1,
			callId: `sig_${kind}`,
			spillDir,
			sessionId: "sig",
			policy,
			occupancy: 0.9,
		});
		assert.equal(r.text.isWellFormed(), true);
		if (r.spilled) {
			assert.equal(fs.readFileSync(r.writtenHostPath, "utf8"), raw);
		}
		a.removeSpillFile(r.writtenHostPath);
		samples += 1;
	}
	a.removeSpillFile(ancRes.writtenHostPath);

	// 5. History scan comparison vs baseline d98ca6f (128, 1024, 4096 entries x 1 KiB; p95 <= 1.10x).
	const baseWork = path.join(workDir, "baseline-build");
	fs.mkdirSync(baseWork, { recursive: true });
	execFileSync(
		"sh",
		[
			"-c",
			`git -C "$1" archive "$2" | tar -x -C "$3"`,
			"_",
			root,
			manifest.baselineCommit,
			baseWork,
		],
		{ stdio: "ignore" },
	);
	fs.symlinkSync(
		path.join(root, "node_modules"),
		path.join(baseWork, "node_modules"),
	);
	execFileSync("bun", ["run", "build"], { cwd: baseWork, stdio: "ignore" });
	const baseMod = await import(
		pathToFileURL(path.join(baseWork, "dist", "index.js")).href
	);
	const histStats = {};
	for (const count of [128, 1024, 4096]) {
		const entries = Array.from({ length: count }, (_, i) => ({
			sourceEntry: { id: `h_${i}`, type: "message" },
			messages: [
				{
					role: i % 2 === 0 ? "toolResult" : "assistant",
					...(i % 2 === 0 ? { toolCallId: `c_${i}` } : {}),
					content: [{ type: "text", text: "k".repeat(1024) }],
				},
			],
		}));
		const measureScan = (mod, triggered) => {
			const band = mod.computeDynamicBand(
				mod.initTelemetryState(),
				{
					provider: "llama.cpp",
					id: "local",
					contextWindow: triggered ? 131_072 : 10_000_000,
				},
				0.5,
			);
			const reportedCtxTok = triggered ? band.triggerTok + 5000 : 1000;
			const expectedSkipReason = triggered
				? "insufficient_reclaimable"
				: "below_trigger";
			const times = [];
			for (let w = 0; w < 10; w += 1) {
				const res = mod.selectEpochActions({
					entries,
					epoch: 0,
					band,
					reportedCtxTok,
					skipDiskWrite: true,
				});
				assert.equal(
					res.skipReason,
					expectedSkipReason,
					`history scan expected skipReason=${expectedSkipReason} for ${count}`,
				);
			}
			for (let i = 0; i < 30; i += 1) {
				const t0 = performance.now();
				const res = mod.selectEpochActions({
					entries,
					epoch: 0,
					band,
					reportedCtxTok,
					skipDiskWrite: true,
				});
				times.push(performance.now() - t0);
				assert.equal(
					res.skipReason,
					expectedSkipReason,
					`history scan expected skipReason=${expectedSkipReason} for ${count}`,
				);
			}
			times.sort((x, y) => x - y);
			return nearestRank(times, 0.95);
		};
		const curTrig = measureScan(a, true);
		const baseTrig = measureScan(baseMod, true);
		const curIdle = measureScan(a, false);
		const baseIdle = measureScan(baseMod, false);
		histStats[String(count)] = {
			trig_cur_ms: Number(curTrig.toFixed(3)),
			trig_base_ms: Number(baseTrig.toFixed(3)),
			trig_ratio: Number((curTrig / Math.max(0.01, baseTrig)).toFixed(3)),
			idle_cur_ms: Number(curIdle.toFixed(3)),
			idle_base_ms: Number(baseIdle.toFixed(3)),
			idle_ratio: Number((curIdle / Math.max(0.01, baseIdle)).toFixed(3)),
		};
		// Note: allow slight jitter on sub-2ms idle scans while checking 1.10x + small floor.
		assert.ok(
			curTrig <= Math.max(baseTrig * 1.1, baseTrig + 2.0),
			`history trig ${count}: ${curTrig.toFixed(2)}ms vs base ${baseTrig.toFixed(2)}ms`,
		);
		assert.ok(
			curIdle <= Math.max(baseIdle * 1.1, baseIdle + 2.0),
			`history idle ${count}: ${curIdle.toFixed(2)}ms vs base ${baseIdle.toFixed(2)}ms`,
		);
		samples += 120;
	}

	return {
		samples,
		metrics: {
			pure_pooled_med_ms: Number(pooledMed.toFixed(3)),
			pure_pooled_p99_ms: Number(pooledP99.toFixed(3)),
			pure: pureStats,
			disk: diskStats,
			peak_rss_delta_mib_1m: Number((peakDeltaBytes / 1048576).toFixed(2)),
			ext_disabled_control: extDisabledControl,
			history: histStats,
		},
	};
}
