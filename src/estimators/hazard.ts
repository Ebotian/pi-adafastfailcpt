// L1: Bounded circular-window Phi-accrual silence estimator fused with
// per-command-family Weibull wall hazard.
// Module deps: mod.config ONLY.

import {
	clampUnit,
	deriveFailFastPolicy,
	type FailFastPolicy,
	type HardCaps,
} from "../core/config.ts";

export type { FailFastPolicy, HardCaps };

export const RING_CAPACITY = 64;
export const MAX_COMMAND_FAMILIES = 32;

export type LivenessPhase = "ok" | "warn" | "terminate";
export type TerminationReason = "none" | "silence" | "wall_hazard" | "hard_cap";

export interface HazardStreamState {
	readonly intervalsMs: Float64Array;
	readonly head: number;
	readonly count: number;
	readonly sum: number;
	readonly sumSq: number;
	readonly startedAtMs: number;
	readonly lastChunkMs: number;
	readonly chunkCount: number;
}

export interface CommandFamilyProfile {
	readonly family: string;
	readonly baseQuantileSec: number;
}

export interface SurvivalEvaluation {
	readonly phase: LivenessPhase;
	readonly reason: TerminationReason;
	readonly liveness: number;
	readonly phiIdle: number;
	readonly hWall: number;
	readonly family: string;
	readonly qFamSec: number;
	readonly tSilentMs: number;
	readonly elapsedMs: number;
	readonly policy: FailFastPolicy;
}

const FAST_IO_RX =
	/^\s*(?:ls|cat|rg|fd|fdfind|head|tail|stat|wc|jq|yq|echo|printf|pwd|id|uname|file|strings|readelf|nm|git\s+(?:status|diff|log|rev-parse))(?:\s|$)/;
const VCS_NET_RX =
	/\b(?:git\s+(?:fetch|pull|push|clone)|curl|wget|ssh|scp|rsync|sshpass)\b/;
const BUILD_TEST_RX =
	/(?:^|[\s;|&(])(?:cargo|make|cmake|ninja|gcc|g\+\+|c\+\+|clang(?:\+\+)?|go\s+(?:build|test|run)|bun\s+(?:test|build|install)|npm|pnpm|pytest|jest|vitest|verilator|yosys|docker\s+build|pip|uv|apt|apt-get|dpkg)(?=$|[\s;|&)])/;
const COMPUTE_SCRIPT_RX =
	/\b(?:python3?|bash|sh|node|bun|time|timeout|codemode|gym\.py|run_verifiers)\b/;

function erfcApprox(x: number): number {
	const z = Math.abs(x);
	const t = 1 / (1 + 0.5 * z);
	const ans =
		t *
		Math.exp(
			-z * z -
				1.26551223 +
				t *
					(1.00002368 +
						t *
							(0.37409196 +
								t *
									(0.09678418 +
										t *
											(-0.18628806 +
												t *
													(0.27886807 +
														t *
															(-1.13520398 +
																t *
																	(1.48851587 +
																		t * (-0.82215223 + t * 0.17087277)))))))),
		);
	return x >= 0 ? ans : 2 - ans;
}

export function createHazardStreamState(
	startedAtMs: number,
): HazardStreamState {
	return {
		intervalsMs: new Float64Array(RING_CAPACITY),
		head: 0,
		count: 0,
		sum: 0,
		sumSq: 0,
		startedAtMs,
		lastChunkMs: startedAtMs,
		chunkCount: 0,
	};
}

export function updateFamilyQuantile(
	quantiles: Map<string, number>,
	family: string,
	elapsedSec: number,
	floorSec = 60,
): void {
	if (!Number.isFinite(elapsedSec) || elapsedSec <= 0) return;
	const sample = Math.max(floorSec, elapsedSec);
	const existing = quantiles.get(family);
	if (existing !== undefined) {
		// Online asymmetric tail-scale tracker (expectile-like EWMA with floor).
		// Grows quickly on long runs and decays slowly on short runs. It is NOT
		// an unbiased quantile / p95 estimator.
		const next =
			sample > existing
				? existing + 0.35 * (sample - existing)
				: existing - 0.018 * (existing - sample);
		quantiles.delete(family);
		quantiles.set(family, Number(Math.max(floorSec, next).toFixed(2)));
		return;
	}
	if (quantiles.size >= MAX_COMMAND_FAMILIES) {
		const oldest = quantiles.keys().next().value;
		if (oldest !== undefined) quantiles.delete(oldest);
	}
	quantiles.set(family, Number(sample.toFixed(2)));
}

export function classifyCommandFamily(command: string): CommandFamilyProfile {
	const trimmed = command.trim();
	if (!trimmed) return { family: "default", baseQuantileSec: 260 };

	// Split compound shell commands respecting simple quotes; pick the most
	// conservative (longest baseQuantileSec) family across all segments.
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < trimmed.length; i += 1) {
		const ch = trimmed[i] ?? "";
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (quote !== null) {
			cur += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			cur += ch;
			quote = ch;
			continue;
		}
		const next = trimmed[i + 1] ?? "";
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i += 1;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "\n") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());
	if (segments.length === 0) {
		return { family: "default", baseQuantileSec: 260 };
	}

	let chosen: CommandFamilyProfile = {
		family: "fast_io",
		baseQuantileSec: 60,
	};
	for (const seg of segments) {
		let prof: CommandFamilyProfile;
		if (BUILD_TEST_RX.test(seg)) {
			prof = { family: "build_test", baseQuantileSec: 360 };
		} else if (COMPUTE_SCRIPT_RX.test(seg)) {
			prof = { family: "compute_script", baseQuantileSec: 320 };
		} else if (VCS_NET_RX.test(seg)) {
			prof = { family: "vcs_net", baseQuantileSec: 300 };
		} else if (FAST_IO_RX.test(seg)) {
			prof = { family: "fast_io", baseQuantileSec: 60 };
		} else {
			prof = { family: "default", baseQuantileSec: 260 };
		}
		if (prof.baseQuantileSec > chosen.baseQuantileSec) {
			chosen = prof;
		}
	}
	return chosen;
}

export function recordChunkInterval(
	state: HazardStreamState,
	nowMs: number,
): HazardStreamState {
	const safeNow = Number.isFinite(nowMs)
		? Math.max(state.lastChunkMs, nowMs)
		: state.lastChunkMs;
	if (state.chunkCount === 0) {
		return {
			...state,
			lastChunkMs: safeNow,
			chunkCount: 1,
		};
	}

	const dt = Math.max(1, safeNow - state.lastChunkMs);
	// Copy-on-write so hypothetical predictions never mutate caller ring buffers.
	const intervalsMs = new Float64Array(state.intervalsMs);
	let sum = state.sum;
	let sumSq = state.sumSq;
	let count = state.count;
	if (count === RING_CAPACITY) {
		const old = intervalsMs[state.head] ?? 0;
		sum -= old;
		sumSq -= old * old;
	} else {
		count += 1;
	}
	intervalsMs[state.head] = dt;
	sum += dt;
	sumSq += dt * dt;
	const head = (state.head + 1) % RING_CAPACITY;

	return {
		intervalsMs,
		head,
		count,
		sum: Math.max(0, sum),
		sumSq: Math.max(0, sumSq),
		startedAtMs: state.startedAtMs,
		lastChunkMs: safeNow,
		chunkCount: state.chunkCount + 1,
	};
}

export function computePhiSuspicion(
	state: HazardStreamState,
	nowMs: number,
	policy: Pick<FailFastPolicy, "priorMeanMs" | "priorStdMs" | "minSigmaMs">,
	incomingChunkMs?: number,
): number {
	const cur =
		incomingChunkMs !== undefined
			? recordChunkInterval(state, incomingChunkMs)
			: state;
	const tSilent = Math.max(0, nowMs - cur.lastChunkMs);
	if (tSilent <= 0) return 0;

	let mu = policy.priorMeanMs;
	let sigma = policy.priorStdMs;
	if (cur.count >= 2) {
		const sampleMean = cur.sum / cur.count;
		const variance = Math.max(
			0,
			cur.sumSq / cur.count - sampleMean * sampleMean,
		);
		mu = Math.max(sampleMean, policy.priorMeanMs * 0.25);
		sigma = Math.max(Math.sqrt(variance), policy.minSigmaMs);
	}

	const z = (tSilent - mu) / (Math.max(1, sigma) * Math.SQRT2);
	const pLater = 0.5 * erfcApprox(z);
	return Number((-Math.log10(Math.max(pLater, 1e-12))).toFixed(6));
}

export function computeWallHazard(
	command: string,
	elapsedMs: number,
	wallHazardScale: number,
	familyQuantiles?: ReadonlyMap<string, number>,
	weibullK = 2.0,
): {
	readonly family: string;
	readonly qFamSec: number;
	readonly hWall: number;
} {
	const { family, baseQuantileSec } = classifyCommandFamily(command);
	const rawQ = familyQuantiles?.get(family) ?? baseQuantileSec;
	const qFamSec = Math.max(1, rawQ * Math.max(0.1, wallHazardScale));
	const elapsedSec = Math.max(0, elapsedMs / 1000);
	const hWall = (elapsedSec / qFamSec) ** weibullK;
	return {
		family,
		qFamSec: Number(qFamSec.toFixed(2)),
		hWall: Number(Math.min(100, hWall).toFixed(6)),
	};
}

export function evaluateSurvivalState(input: {
	readonly command: string;
	readonly stream: HazardStreamState;
	readonly nowMs: number;
	readonly strictness?: number;
	readonly hardCaps?: HardCaps;
	readonly familyQuantiles?: ReadonlyMap<string, number>;
	readonly policyOverride?: Partial<FailFastPolicy>;
}): SurvivalEvaluation {
	const basePolicy = deriveFailFastPolicy({
		strictness: clampUnit(input.strictness ?? 0.3),
		...(input.hardCaps !== undefined ? { hardCaps: input.hardCaps } : {}),
	});
	const policy: FailFastPolicy = input.policyOverride
		? { ...basePolicy, ...input.policyOverride }
		: basePolicy;

	const elapsedMs = Math.max(0, input.nowMs - input.stream.startedAtMs);
	const tSilentMs = Math.max(0, input.nowMs - input.stream.lastChunkMs);
	const phiIdle = computePhiSuspicion(input.stream, input.nowMs, policy);
	const wall = computeWallHazard(
		input.command,
		elapsedMs,
		policy.wallHazardScale,
		input.familyQuantiles,
		policy.weibullK,
	);

	const maxBashSec = policy.hardCaps.maxBashSec;
	if (maxBashSec !== undefined && elapsedMs / 1000 >= maxBashSec) {
		return {
			phase: "terminate",
			reason: "hard_cap",
			liveness: 0,
			phiIdle,
			hWall: wall.hWall,
			family: wall.family,
			qFamSec: wall.qFamSec,
			tSilentMs,
			elapsedMs,
			policy,
		};
	}

	const phiNorm = phiIdle / Math.max(0.1, policy.phiCrit);
	const liveness = Number(Math.exp(-(phiNorm + wall.hWall)).toFixed(6));
	const recentWindowMs =
		policy.recentProgressWindowMs !== undefined &&
		Number.isFinite(policy.recentProgressWindowMs) &&
		policy.recentProgressWindowMs >= 0
			? policy.recentProgressWindowMs
			: 2_000;
	const hasRecentProgress =
		input.stream.chunkCount > 0 && tSilentMs <= recentWindowMs;
	let phase: LivenessPhase = "ok";
	let reason: TerminationReason = "none";
	if (liveness <= 0.2) {
		if (hasRecentProgress && policy.legacyWallKillWhileActive !== true) {
			// Default protection: never soft-kill an actively outputting command
			// solely on wall hazard; explicit hardCaps.maxBashSec still overrides above.
			phase = "warn";
			reason = "wall_hazard";
		} else {
			phase = "terminate";
			reason = phiNorm >= wall.hWall ? "silence" : "wall_hazard";
		}
	} else if (liveness <= 0.5) {
		phase = "warn";
		reason = phiNorm >= wall.hWall ? "silence" : "wall_hazard";
	}

	return {
		phase,
		reason,
		liveness,
		phiIdle,
		hWall: wall.hWall,
		family: wall.family,
		qFamSec: wall.qFamSec,
		tSilentMs,
		elapsedMs,
		policy,
	};
}
