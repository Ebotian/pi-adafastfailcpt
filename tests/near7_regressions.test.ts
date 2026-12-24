import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type ProjectedEntryLike,
	planTurnBoundary,
	selectEpochActions,
} from "../src/engines/epoch.ts";
import {
	computeDynamicBand,
	initTelemetryState,
} from "../src/estimators/telemetry.ts";

function buildHeavyHistory(count: number): ProjectedEntryLike[] {
	const entries: ProjectedEntryLike[] = [];
	for (let i = 0; i < count; i += 1) {
		entries.push({
			sourceEntry: { id: `a_${i}`, type: "message" },
			messages: [
				{
					role: "assistant",
					provider: "llama.cpp",
					content: [
						{
							type: "thinking",
							thinking: "reasoning step ".repeat(350),
							thinkingSignature: "reasoning_content",
						},
						{
							type: "toolCall",
							id: `tc_${i}`,
							name: "bash",
							arguments: { command: `cmd_${i}` },
						},
					],
				},
			],
		});
		entries.push({
			sourceEntry: { id: `tr_${i}`, type: "message" },
			messages: [
				{
					role: "toolResult",
					toolCallId: `tc_${i}`,
					toolName: "bash",
					content: [{ type: "text", text: `line_${i}_${"x".repeat(4_800)}` }],
				},
			],
		});
	}
	return entries;
}

describe("near7 regressions: epoch estimation & deadline guard", () => {
	test("trusts authoritative reportedCtxTok over hex-inflated rhoHat reconstruction", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-near7-epo-"));
		try {
			const model = {
				provider: "llama.cpp",
				id: "local-262k",
				contextWindow: 262_144,
				cost: { input: 0, cacheRead: 0 },
			};
			// High rhoHat (0.63) inflates ~294k chars into ~185k reconstructedTok (> triggerTok 176,685),
			// while authoritative reportedCtxTok is only 123,000 (~47% occupancy).
			const band = computeDynamicBand(
				initTelemetryState({ initialRho: 0.63 }),
				model,
				0.35,
			);
			const entries = buildHeavyHistory(29);
			const res = selectEpochActions({
				entries,
				epoch: 0,
				band,
				reportedCtxTok: 123_000,
				spillDir: tmpDir,
				sessionId: "s_auth",
			});
			expect(res.triggered).toBe(false);
			expect(res.skipReason).toBe("below_trigger");
			expect(res.currentTok).toBe(123_000);

			// Omitted / 0 reportedCtxTok still falls back to reconstructedTok.
			const fallbackRes = selectEpochActions({
				entries,
				epoch: 0,
				band,
				skipDiskWrite: true,
			});
			expect(fallbackRes.currentTok).toBeGreaterThan(band.triggerTok);
			expect(fallbackRes.triggered).toBe(true);

			// Down-calibrates reclaim accounting when reconstructedTok > reportedCtxTok.
			const overEstRes = selectEpochActions({
				entries: buildHeavyHistory(45),
				epoch: 0,
				band,
				reportedCtxTok: 180_000,
				spillDir: tmpDir,
				sessionId: "s_cal",
			});
			expect(overEstRes.triggered).toBe(true);
			expect(overEstRes.reclaimedTok).toBeGreaterThan(0);
			expect(overEstRes.reclaimedTok).toBeLessThan(120_000);
			expect(overEstRes.projectedTok).toBe(180_000 - overEstRes.reclaimedTok);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("skips non-emergency compaction when deadline is imminent, allows >=90% emergency", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-near7-dl-"));
		try {
			const model = {
				provider: "llama.cpp",
				id: "local-262k",
				contextWindow: 262_144,
				cost: { input: 0, cacheRead: 0 },
			};
			const entries = buildHeavyHistory(35);
			const common = {
				entries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				model,
				pressure: 0.35,
				willContinue: true,
				spillDir: tmpDir,
				sessionId: "s_dl_guard",
				sessionStartMs: 0,
				sessionDeadlineSec: 1_080,
				nowMs: (1_080 - 150) * 1_000,
			};

			// 72% occupancy with 150s remaining -> skip compaction to preserve KV cache.
			const guarded = planTurnBoundary({
				...common,
				currentTok: 188_000,
			});
			expect(guarded.compactionPlan.triggered).toBe(false);
			expect(guarded.compactionPlan.skipReason).toBe("deadline_imminent");

			// >=90% emergency overflow still compacts even inside guard window.
			const emergency = planTurnBoundary({
				...common,
				currentTok: 238_000,
			});
			expect(emergency.compactionPlan.triggered).toBe(true);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
