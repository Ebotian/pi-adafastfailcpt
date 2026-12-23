import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root }) {
	const hazMod = await import(
		pathToFileURL(path.join(root, "dist", "estimators", "hazard.js")).href
	);
	let samples = 0;

	// 1. Command family classification: g++ and compound commands must NOT fall back to default/fast_io.
	assert.equal(
		hazMod.classifyCommandFamily("g++ main.cc").family,
		"build_test",
	);
	assert.equal(
		hazMod.classifyCommandFamily("echo start && make").family,
		"build_test",
	);
	assert.equal(
		hazMod.classifyCommandFamily("echo hi && unknown_tool").family,
		"default",
	);
	assert.equal(
		hazMod.classifyCommandFamily("ls -la | wc -l").family,
		"fast_io",
	);
	samples += 4;

	// 2. Active continuous output (`make` 1 chunk/s for 1100s) MUST NOT terminate by default.
	let active = hazMod.createHazardStreamState(0);
	let activeKills = 0;
	for (let i = 0; i <= 1100; i += 1) {
		active = hazMod.recordChunkInterval(active, 1000 * i);
		const ev = hazMod.evaluateSurvivalState({
			command: "make",
			stream: active,
			nowMs: 1000 * i,
		});
		if (ev.phase === "terminate") activeKills += 1;
	}
	assert.equal(activeKills, 0, "continuous output must have 0 kills");
	// Explicit legacy opt-in restores old wall-hazard kill behavior.
	const legacy = hazMod.evaluateSurvivalState({
		command: "make",
		stream: active,
		nowMs: 1_100_000,
		policyOverride: { legacyWallKillWhileActive: true },
	});
	assert.equal(legacy.phase, "terminate");
	// Explicit hard cap still terminates immediately even while actively outputting.
	const hard = hazMod.evaluateSurvivalState({
		command: "make",
		stream: active,
		nowMs: 1_100_000,
		hardCaps: { maxBashSec: 600 },
	});
	assert.equal(hard.phase, "terminate");
	assert.equal(hard.reason, "hard_cap");
	samples += 3;

	// 3. Original 240 active build corpus + per-family false-kill report (FPR <= 2%).
	const templates = [
		"cargo build --release",
		"make -j8",
		"pytest -q",
		"git fetch --all",
		"python3 train.py",
		"bun test",
		"rg -n foo src/",
		"custom_batch_job --workers 4",
	];
	const fq = new Map();
	const familyKills = {};
	let falseKills = 0;
	for (let i = 0; i < 240; i += 1) {
		const cmd = templates[i % templates.length];
		const { family, baseQuantileSec } = hazMod.classifyCommandFamily(cmd);
		familyKills[family] = familyKills[family] ?? { total: 0, killed: 0 };
		familyKills[family].total += 1;
		const durSec =
			family === "fast_io" ? 10 + ((i * 19) % 105) : 35 + ((i * 37) % 385);
		const interval = 2000 + (i % 5) * 600;
		let s = hazMod.createHazardStreamState(0);
		let killed = false;
		for (let t = interval; t < durSec * 1000; t += interval) {
			const ev = hazMod.evaluateSurvivalState({
				command: cmd,
				stream: s,
				nowMs: t,
				strictness: 0.3,
				familyQuantiles: fq,
			});
			if (ev.phase === "terminate") {
				killed = true;
				break;
			}
			s = hazMod.recordChunkInterval(s, t);
		}
		if (killed) {
			falseKills += 1;
			familyKills[family].killed += 1;
		} else {
			hazMod.updateFamilyQuantile(fq, family, durSec, baseQuantileSec);
		}
		samples += 1;
	}
	assert.ok((100 * falseKills) / 240 <= 2.0, `FPR too high: ${falseKills}/240`);

	// 4. Original 10 silent hangs >= 9/10 detected within 60s.
	const hangs = [
		{ command: "git push origin main", pre: [] },
		{ command: "git pull origin main", pre: [500] },
		{ command: "git fetch --all", pre: [400, 900] },
		{ command: "python3 -c 'import signal; signal.pause()'", pre: [] },
		{ command: "curl -sS https://example.invalid/data", pre: [] },
		{ command: "make -j4", pre: [200, 500, 800, 1100, 1400] },
		{ command: "cargo test", pre: [300, 600, 900, 1200] },
		{ command: "bun test", pre: [200, 400, 600, 800, 1000] },
		{ command: "pytest -q", pre: [500, 1000, 1500] },
		{ command: "docker build .", pre: [1000, 2000, 3000] },
	];
	let detected = 0;
	let maxDetectSec = 0;
	for (const h of hangs) {
		let s = hazMod.createHazardStreamState(0);
		let start = 0;
		for (const c of h.pre) {
			s = hazMod.recordChunkInterval(s, c);
			start = c;
		}
		for (let t = start + 1000; t <= start + 60_000; t += 1000) {
			const ev = hazMod.evaluateSurvivalState({
				command: h.command,
				stream: s,
				nowMs: t,
				strictness: 0.3,
			});
			if (ev.phase === "terminate") {
				detected += 1;
				maxDetectSec = Math.max(maxDetectSec, (t - start) / 1000);
				break;
			}
		}
		samples += 1;
	}
	assert.ok(detected >= 9, `only detected ${detected}/10 hangs`);
	assert.ok(maxDetectSec <= 60);

	return {
		samples,
		metrics: {
			active_continuous_kills: activeKills,
			corpus_false_kills: falseKills,
			hangs_detected: detected,
			max_detect_sec: maxDetectSec,
			family_kills: familyKills,
		},
	};
}
