import { describe, expect, test } from "bun:test";
import {
	canPruneHistoryThinking,
	computeDynamicBand,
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

describe("effective_kappa", () => {
	test("lifts triggerTok and minReclaimRatio for zero-cost local models with live KV reuse while preserving static prior and priced kappa", () => {
		const local262k = {
			provider: "llama.cpp",
			id: "local-262k",
			contextWindow: 262_144,
			cost: { input: 0, cacheRead: 0 },
		};

		// Unobserved default prior stays identical to static deriveCtxPolicy.
		const unobserved = computeDynamicBand(
			initTelemetryState(),
			local262k,
			0.35,
		);
		expect(unobserved.policy.kappa).toBe(0);
		expect(unobserved.policy.uHigh).toBeCloseTo(0.674, 6);
		expect(unobserved.triggerTok).toBe(176_685);
		expect(unobserved.minReclaimRatio).toBe(0.15);

		// Steady high KV reuse on slow local prefill (0.8 ms/tok and 1.3 ms/tok) lifts triggerTok and minReclaimRatio.
		const cachedDefault = computeDynamicBand(
			initTelemetryState({ initialPrefillMsPerTok: 0.8 }),
			local262k,
			0.35,
			false,
			{ cacheHitRatio: 0.99 },
		);
		expect(cachedDefault.policy.kappa).toBeGreaterThan(0.85);
		expect(cachedDefault.policy.uHigh).toBeGreaterThan(0.76);
		expect(cachedDefault.triggerTok).toBeGreaterThan(200_000);
		expect(cachedDefault.minReclaimRatio).toBeGreaterThan(0.28);

		const cachedSlowP0 = computeDynamicBand(
			initTelemetryState({ initialPrefillMsPerTok: 1.3 }),
			local262k,
			0,
			false,
			{ cacheHitRatio: 0.99 },
		);
		expect(cachedSlowP0.policy.uHigh).toBeGreaterThan(0.82);
		expect(cachedSlowP0.triggerTok).toBeGreaterThan(215_000);

		// Zero cache hits keep local zero-cost model at static prior.
		const noCache = computeDynamicBand(
			initTelemetryState({ initialPrefillMsPerTok: 1.3 }),
			local262k,
			0.35,
			false,
			{ cacheHitRatio: 0 },
		);
		expect(noCache.policy.kappa).toBe(0);
		expect(noCache.policy.uHigh).toBeCloseTo(0.674, 6);
		expect(noCache.minReclaimRatio).toBe(0.15);

		// Ultra-fast prefill (0.02 ms/tok) produces smaller kappaTime and triggerTok than slow local GPU.
		const fastPrefill = computeDynamicBand(
			initTelemetryState({ initialPrefillMsPerTok: 0.02 }),
			local262k,
			0.35,
			false,
			{ cacheHitRatio: 0.99 },
		);
		expect(fastPrefill.policy.kappa).toBeLessThan(0.25);
		expect(fastPrefill.triggerTok).toBeLessThan(cachedDefault.triggerTok);

		// Paid cached API retains max(priceKappa, timeKappa).
		const paidApi = {
			provider: "deepseek",
			id: "deepseek-chat",
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.02 },
		};
		const paidUnobserved = computeDynamicBand(
			initTelemetryState(),
			paidApi,
			0.35,
		);
		expect(paidUnobserved.policy.kappa).toBeCloseTo(0.98, 6);
		const paidZeroHit = computeDynamicBand(
			initTelemetryState(),
			paidApi,
			0.35,
			false,
			{ cacheHitRatio: 0 },
		);
		expect(paidZeroHit.policy.kappa).toBeCloseTo(0.98, 6);
	});
});
