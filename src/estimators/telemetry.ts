// L1: Online EWMA tokenizer density, re-prefill switching cost estimation,
// and model.compat thinking-safety gate.
// Module deps: mod.config ONLY.

import {
	type CtxPolicy,
	clampUnit,
	deriveCtxPolicy,
	type HardCaps,
	type ModelMetadataLike,
} from "../core/config.ts";

export type { CtxPolicy, HardCaps, ModelMetadataLike };

export interface TelemetryState {
	readonly rhoHat: number;
	readonly rhoSamples: number;
	readonly prefillMsPerTokHat: number;
	readonly cacheHitRatioHat: number;
	readonly cacheHitSamples: number;
	readonly epochCount: number;
}

export interface RhoObservation {
	readonly deltaTok: number;
	readonly deltaChars: number;
}

export interface PrefillCostObservation {
	readonly reprefillTokens?: number;
	readonly reprefillMs?: number;
	readonly cacheHitRatio?: number;
}

export interface DynamicBand {
	readonly state: TelemetryState;
	readonly policy: CtxPolicy;
	readonly triggerTok: number;
	readonly targetLowTok: number;
	readonly minReclaimTok: number;
	readonly minReclaimRatio: number;
	readonly allowPruneThinking: boolean;
}

const MIN_RHO = 0.05;
const MAX_RHO = 2.0;
const MIN_DELTA_CHARS = 100;
const NON_PRUNABLE_PROVIDER_RX =
	/anthropic|deepseek|google|gemini|vertex|bedrock/i;

export function initTelemetryState(opts?: {
	readonly initialRho?: number;
	readonly initialPrefillMsPerTok?: number;
}): TelemetryState {
	const rawRho = opts?.initialRho;
	const rhoHat =
		rawRho !== undefined &&
		Number.isFinite(rawRho) &&
		rawRho >= MIN_RHO &&
		rawRho <= MAX_RHO
			? rawRho
			: 0.42;
	const rawPrefill = opts?.initialPrefillMsPerTok;
	const prefillMsPerTokHat =
		rawPrefill !== undefined && Number.isFinite(rawPrefill) && rawPrefill > 0
			? rawPrefill
			: 0.8;
	return {
		rhoHat,
		rhoSamples: 0,
		prefillMsPerTokHat,
		cacheHitRatioHat: 0,
		cacheHitSamples: 0,
		epochCount: 0,
	};
}

export function updateRhoEwma(
	state: TelemetryState,
	obs: RhoObservation,
	alpha = 0.25,
): TelemetryState {
	if (
		!Number.isFinite(obs.deltaTok) ||
		!Number.isFinite(obs.deltaChars) ||
		obs.deltaTok <= 0 ||
		obs.deltaChars < MIN_DELTA_CHARS
	) {
		return state;
	}
	const raw = obs.deltaTok / obs.deltaChars;
	if (!Number.isFinite(raw) || raw < MIN_RHO || raw > MAX_RHO) {
		return state;
	}
	const baseAlpha = Number.isFinite(alpha)
		? Math.min(1, Math.max(0.01, alpha))
		: 0.25;
	const effAlpha =
		state.rhoSamples < 4
			? Math.max(baseAlpha, 1 / (state.rhoSamples + 1))
			: baseAlpha;
	const nextLogRho =
		(1 - effAlpha) * Math.log(state.rhoHat) + effAlpha * Math.log(raw);
	const rhoHat = Math.exp(nextLogRho);
	return {
		...state,
		rhoHat: Number(Math.min(MAX_RHO, Math.max(MIN_RHO, rhoHat)).toFixed(6)),
		rhoSamples: state.rhoSamples + 1,
	};
}

const MIN_PREFILL_MS_PER_TOK = 0.005;
const MAX_PREFILL_MS_PER_TOK = 25.0;
const PREFILL_HALF_SAT_MS_PER_TOK = 0.1;
const MIN_RECLAIM_RATIO_BASE = 0.15;
const MIN_RECLAIM_RATIO_KAPPA_SPAN = 0.15;

export function updatePrefillCostEwma(
	state: TelemetryState,
	obs?: PrefillCostObservation,
	alpha = 0.25,
): TelemetryState {
	if (!obs) return state;
	const a = Number.isFinite(alpha) ? Math.min(1, Math.max(0.01, alpha)) : 0.25;
	let prefillMsPerTokHat = state.prefillMsPerTokHat;
	let cacheHitRatioHat = state.cacheHitRatioHat;
	let cacheHitSamples = state.cacheHitSamples;
	let changed = false;

	if (
		obs.reprefillTokens !== undefined &&
		obs.reprefillMs !== undefined &&
		Number.isFinite(obs.reprefillTokens) &&
		Number.isFinite(obs.reprefillMs) &&
		obs.reprefillTokens > 0 &&
		obs.reprefillMs > 0
	) {
		const sample = obs.reprefillMs / obs.reprefillTokens;
		if (
			Number.isFinite(sample) &&
			sample >= MIN_PREFILL_MS_PER_TOK &&
			sample <= MAX_PREFILL_MS_PER_TOK
		) {
			prefillMsPerTokHat = Math.min(
				MAX_PREFILL_MS_PER_TOK,
				Math.max(
					MIN_PREFILL_MS_PER_TOK,
					(1 - a) * prefillMsPerTokHat + a * sample,
				),
			);
			changed = true;
		}
	}

	if (obs.cacheHitRatio !== undefined && Number.isFinite(obs.cacheHitRatio)) {
		const hit = clampUnit(obs.cacheHitRatio);
		const effAlpha =
			cacheHitSamples < 4 ? Math.max(a, 1 / (cacheHitSamples + 1)) : a;
		cacheHitRatioHat =
			cacheHitSamples === 0
				? hit
				: (1 - effAlpha) * cacheHitRatioHat + effAlpha * hit;
		cacheHitSamples += 1;
		changed = true;
	}

	if (!changed) return state;

	return {
		...state,
		prefillMsPerTokHat: Number(prefillMsPerTokHat.toFixed(6)),
		cacheHitRatioHat: Number(clampUnit(cacheHitRatioHat).toFixed(6)),
		cacheHitSamples,
	};
}

function computeWallClockKappa(state: TelemetryState): number {
	if (state.cacheHitSamples <= 0) return 0;
	const hit = clampUnit(state.cacheHitRatioHat);
	const tau = Math.max(0, state.prefillMsPerTokHat);
	if (hit <= 0 || tau <= 0) return 0;
	return clampUnit(hit * (tau / (tau + PREFILL_HALF_SAT_MS_PER_TOK)));
}

export function canPruneHistoryThinking(
	model?: ModelMetadataLike,
	forceAllow = false,
): boolean {
	if (forceAllow) return true;
	if (!model) return false;
	const compat = model.compat;
	if (compat?.requiresReasoningContentOnAssistantMessages === true) {
		return false;
	}
	if (
		compat?.requiresThinkingSignatures === true ||
		compat?.preserveThinkingBlocks === true
	) {
		return false;
	}
	const descriptor = [model.provider ?? "", model.api ?? "", model.id ?? ""]
		.join(" ")
		.trim();
	if (descriptor.length > 0 && NON_PRUNABLE_PROVIDER_RX.test(descriptor)) {
		return false;
	}
	return true;
}

export function computeDynamicBand(
	state: TelemetryState,
	model?: ModelMetadataLike,
	pressure = 0.5,
	forcePruneThinking = false,
	prefillObs?: PrefillCostObservation,
): DynamicBand {
	const nextState = updatePrefillCostEwma(state, prefillObs);
	const kappaTime = computeWallClockKappa(nextState);
	const policy = deriveCtxPolicy({
		...(model?.contextWindow !== undefined
			? { contextWindow: model.contextWindow }
			: {}),
		...(model?.cost !== undefined ? { cost: model.cost } : {}),
		pressure,
		...(kappaTime > 0 ? { effectiveKappa: kappaTime } : {}),
	});
	const minReclaimRatio = Number(
		(
			MIN_RECLAIM_RATIO_BASE +
			MIN_RECLAIM_RATIO_KAPPA_SPAN * policy.kappa
		).toFixed(4),
	);
	const allowPruneThinking = canPruneHistoryThinking(model, forcePruneThinking);
	return {
		state: nextState,
		policy,
		triggerTok: Math.round(policy.uHigh * policy.contextWindow),
		targetLowTok: Math.round(policy.uLow * policy.contextWindow),
		minReclaimTok: policy.minReclaimTok,
		minReclaimRatio,
		allowPruneThinking,
	};
}

export function observeTurnTelemetry(
	state: TelemetryState,
	obs: {
		readonly currentTok: number;
		readonly deltaTok?: number;
		readonly deltaChars?: number;
		readonly reprefillTokens?: number;
		readonly reprefillMs?: number;
		readonly cacheHitRatio?: number;
	},
	model?: ModelMetadataLike,
	pressure = 0.5,
	forcePruneThinking = false,
): {
	readonly state: TelemetryState;
	readonly band: DynamicBand;
	readonly occupancy: number;
} {
	const afterRho =
		obs.deltaTok !== undefined && obs.deltaChars !== undefined
			? updateRhoEwma(state, {
					deltaTok: obs.deltaTok,
					deltaChars: obs.deltaChars,
				})
			: state;
	const hasPrefillObs =
		obs.reprefillTokens !== undefined ||
		obs.reprefillMs !== undefined ||
		obs.cacheHitRatio !== undefined;
	const band = computeDynamicBand(
		afterRho,
		model,
		pressure,
		forcePruneThinking,
		hasPrefillObs
			? {
					...(obs.reprefillTokens !== undefined
						? { reprefillTokens: obs.reprefillTokens }
						: {}),
					...(obs.reprefillMs !== undefined
						? { reprefillMs: obs.reprefillMs }
						: {}),
					...(obs.cacheHitRatio !== undefined
						? { cacheHitRatio: obs.cacheHitRatio }
						: {}),
				}
			: undefined,
	);
	const occupancy =
		band.policy.contextWindow > 0
			? Math.max(0, obs.currentTok / band.policy.contextWindow)
			: 0;
	return {
		state: band.state,
		band,
		occupancy,
	};
}
