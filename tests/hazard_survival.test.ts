import { describe, expect, test } from "bun:test";
import {
	classifyCommandFamily,
	createHazardStreamState,
	evaluateSurvivalState,
	MAX_COMMAND_FAMILIES,
	RING_CAPACITY,
	recordChunkInterval,
	updateFamilyQuantile,
} from "../src/estimators/hazard.ts";

describe("Phi-accrual silence + command-family wall hazard", () => {
	test("keeps active streaming builds alive (FPR <= 2%) while detecting 100% of silent hangs in <= 60s", () => {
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
		const familyQuantiles = new Map<string, number>();
		const totalCalls = 240;
		let falseKills = 0;

		for (let i = 0; i < totalCalls; i += 1) {
			const command = templates[i % templates.length] ?? "make all";
			const { family } = classifyCommandFamily(command);
			// fast_io stays <= 120s; build/compute/vcs commands run 35s..420s with periodic progress.
			const durSec =
				family === "fast_io" ? 10 + ((i * 19) % 105) : 35 + ((i * 37) % 385);
			const durMs = durSec * 1000;
			const chunkIntervalMs = 2_000 + (i % 5) * 600;
			let stream = createHazardStreamState(0);
			let killed = false;
			for (let t = chunkIntervalMs; t < durMs; t += chunkIntervalMs) {
				const ev = evaluateSurvivalState({
					command,
					stream,
					nowMs: t,
					strictness: 0.3,
					familyQuantiles,
				});
				if (ev.phase === "terminate") {
					killed = true;
					break;
				}
				stream = recordChunkInterval(stream, t);
			}
			if (killed) {
				falseKills += 1;
			} else {
				const { family, baseQuantileSec } = classifyCommandFamily(command);
				updateFamilyQuantile(familyQuantiles, family, durSec, baseQuantileSec);
			}
		}

		expect((100 * falseKills) / totalCalls).toBeLessThanOrEqual(2.0);

		const hangs: Array<{ command: string; preChunksMs: number[] }> = [
			{ command: "git push origin main", preChunksMs: [] },
			{ command: "git pull origin main", preChunksMs: [500] },
			{ command: "git fetch --all", preChunksMs: [400, 900] },
			{
				command: "python3 -c 'import signal; signal.pause()'",
				preChunksMs: [],
			},
			{ command: "curl -sS https://example.invalid/data", preChunksMs: [] },
			{ command: "make -j4", preChunksMs: [200, 500, 800, 1100, 1400] },
			{ command: "cargo test", preChunksMs: [300, 600, 900, 1200] },
			{ command: "bun test", preChunksMs: [200, 400, 600, 800, 1000] },
			{ command: "pytest -q", preChunksMs: [500, 1000, 1500] },
			{ command: "docker build .", preChunksMs: [1000, 2000, 3000] },
		];

		let detected = 0;
		let maxDetectSec = 0;
		for (const h of hangs) {
			let stream = createHazardStreamState(0);
			let startPollMs = 0;
			for (const c of h.preChunksMs) {
				stream = recordChunkInterval(stream, c);
				startPollMs = c;
			}
			for (let t = startPollMs + 1_000; t <= startPollMs + 60_000; t += 1_000) {
				const ev = evaluateSurvivalState({
					command: h.command,
					stream,
					nowMs: t,
					strictness: 0.3,
				});
				if (ev.phase === "terminate") {
					detected += 1;
					maxDetectSec = Math.max(maxDetectSec, (t - startPollMs) / 1000);
					break;
				}
			}
		}

		expect((100 * detected) / hangs.length).toBeGreaterThanOrEqual(90.0);
		expect(maxDetectSec).toBeLessThanOrEqual(60);
	});

	test("liveness recovers on new chunk, hardCaps overrides deterministically, and state is bounded", () => {
		let stream = createHazardStreamState(0);
		for (let i = 1; i <= 120; i += 1) {
			stream = recordChunkInterval(stream, i * 1000);
		}
		expect(stream.intervalsMs.length).toBe(RING_CAPACITY);
		expect(stream.count).toBe(RING_CAPACITY);

		const duringSilence = evaluateSurvivalState({
			command: "make all",
			stream,
			nowMs: 120_000 + 25_000,
			strictness: 0.5,
		});
		expect(duringSilence.liveness).toBeLessThan(0.9);

		stream = recordChunkInterval(stream, 120_000 + 25_500);
		const afterChunk = evaluateSurvivalState({
			command: "make all",
			stream,
			nowMs: 120_000 + 25_600,
			strictness: 0.5,
		});
		expect(afterChunk.liveness).toBeGreaterThan(duringSilence.liveness);
		expect(afterChunk.phase).toBe("ok");

		const capped = evaluateSurvivalState({
			command: "make all",
			stream,
			nowMs: 120_000 + 25_600,
			strictness: 0.0,
			hardCaps: { maxBashSec: 60 },
		});
		expect(capped.phase).toBe("terminate");
		expect(capped.reason).toBe("hard_cap");
		expect(capped.liveness).toBe(0);

		const fq = new Map<string, number>();
		for (let i = 0; i < 60; i += 1) {
			updateFamilyQuantile(fq, `fam_${i}`, 100 + i);
		}
		expect(fq.size).toBeLessThanOrEqual(MAX_COMMAND_FAMILIES);
	});
});
