import { describe, expect, test } from "bun:test";
import {
	canPruneHistoryThinking,
	initTelemetryState,
	observeTurnTelemetry,
	updateRhoEwma,
} from "../src/estimators/telemetry.ts";

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
	return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function runSyntheticRegime(
	trueRho: number,
	turns = 40,
	jitterSpread = 0.08,
): {
	readonly convErr: number;
	readonly turnErr: number;
	readonly staticErr: number;
} {
	let state = initTelemetryState();
	const turnErrs: number[] = [];
	const staticErrs: number[] = [];
	const trueRhos: number[] = [];
	for (let i = 0; i < turns; i += 1) {
		const wave = Math.sin(i * 1.7) * jitterSpread;
		const rho = trueRho * (1 + wave);
		const deltaChars = 1_500 + (i % 5) * 400;
		const deltaTok = Math.round(deltaChars * rho);
		trueRhos.push(deltaTok / deltaChars);

		turnErrs.push(Math.abs(state.rhoHat * deltaChars - deltaTok) / deltaTok);
		staticErrs.push(Math.abs(0.535 * deltaChars - deltaTok) / deltaTok);

		state = observeTurnTelemetry(
			state,
			{ currentTok: (i + 1) * deltaTok, deltaTok, deltaChars },
			{ contextWindow: 1_000_000, cost: { input: 1, cacheRead: 0.02 } },
		).state;
	}
	const trueMed = median(trueRhos);
	return {
		convErr: Math.abs(state.rhoHat - trueMed) / trueMed,
		turnErr: median(turnErrs),
		staticErr: median(staticErrs),
	};
}

describe("rho_ewma", () => {
	test("log-space EWMA converges within 10% and beats static 0.535 across prose, code, and dense hex regimes", () => {
		const prose = runSyntheticRegime(0.32, 50);
		const mixedCode = runSyntheticRegime(0.37, 50);
		const denseHex = runSyntheticRegime(0.68, 50);

		for (const r of [prose, mixedCode, denseHex]) {
			expect(r.convErr).toBeLessThanOrEqual(0.1);
			expect((1 - r.turnErr / r.staticErr) * 100).toBeGreaterThanOrEqual(30);
		}

		// Outlier & degenerate delta rejection
		const base = initTelemetryState({ initialRho: 0.42 });
		expect(updateRhoEwma(base, { deltaTok: 500, deltaChars: 10 }).rhoHat).toBe(
			0.42,
		);
		expect(
			updateRhoEwma(base, { deltaTok: 5000, deltaChars: 200 }).rhoHat,
		).toBe(0.42);
	});
});

describe("think_compat", () => {
	test("forbids historical thinking stripping on reasoning/signature-required providers", () => {
		expect(canPruneHistoryThinking(undefined)).toBe(false);
		expect(
			canPruneHistoryThinking({
				provider: "deepseek",
				id: "deepseek-v4-flash-vision-exp",
				api: "openai-completions",
				contextWindow: 1_000_000,
				compat: { requiresReasoningContentOnAssistantMessages: true },
			}),
		).toBe(false);
		expect(
			canPruneHistoryThinking({
				provider: "anthropic",
				id: "claude-sonnet-4",
				contextWindow: 200_000,
			}),
		).toBe(false);
		expect(
			canPruneHistoryThinking({
				provider: "google",
				id: "gemini-2.5-pro",
				contextWindow: 1_000_000,
			}),
		).toBe(false);
		expect(
			canPruneHistoryThinking({
				provider: "custom-proxy",
				id: "model-x",
				compat: { requiresThinkingSignatures: true },
			}),
		).toBe(false);
		expect(
			canPruneHistoryThinking({
				provider: "llama.cpp",
				id: "Qwen-35B-A3B",
				api: "openai-completions",
				contextWindow: 131_072,
			}),
		).toBe(true);
		expect(
			canPruneHistoryThinking(
				{
					provider: "deepseek",
					id: "deepseek-flash",
					compat: { requiresReasoningContentOnAssistantMessages: true },
				},
				true,
			),
		).toBe(true);
	});
});
