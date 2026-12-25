// L0: Continuous dimensionless knob normalization and model-metadata policy derivation.
// Zero internal module imports.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const W_REF = 131_072;
export const B_MIN = 4_096;
export const B_0 = 26_624;
export const B_CAP = 65_536;

export interface ModelCostMetadata {
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	readonly cacheWrite?: number;
}

export interface ModelCompatMetadata {
	readonly requiresReasoningContentOnAssistantMessages?: boolean;
	readonly requiresThinkingSignatures?: boolean;
	readonly preserveThinkingBlocks?: boolean;
	readonly [key: string]: unknown;
}

export interface ModelMetadataLike {
	readonly id?: string;
	readonly provider?: string;
	readonly api?: string;
	readonly contextWindow?: number;
	readonly cost?: ModelCostMetadata;
	readonly compat?: ModelCompatMetadata;
}

export interface HardCaps {
	readonly defaultBashSec?: number;
	readonly maxBashSec?: number;
	readonly maxCodemodeMs?: number;
	readonly sessionDeadlineSec?: number;
}

export interface CtxPolicy {
	readonly contextWindow: number;
	readonly pressure: number;
	readonly kappa: number;
	readonly uLow: number;
	readonly uHigh: number;
	readonly u0: number;
	readonly tauU: number;
	readonly gamma: number;
	readonly bMin: number;
	readonly bMax: number;
	readonly keepRecentTurns: number;
	readonly minToolAge: number;
	readonly minToolTok: number;
	readonly minReclaimTok: number;
}

export interface FailFastPolicy {
	readonly strictness: number;
	readonly phiCrit: number;
	readonly wallHazardScale: number;
	readonly priorMeanMs: number;
	readonly priorStdMs: number;
	readonly minSigmaMs: number;
	readonly weibullK: number;
	readonly hardCaps: HardCaps;
	readonly recentProgressWindowMs?: number;
	readonly legacyWallKillWhileActive?: boolean;
}

export type AssistMode = "legacy" | "shadow" | "assist";

export interface RuntimeConfigInput {
	readonly pressure?: number;
	readonly strictness?: number;
	readonly model?: ModelMetadataLike;
	readonly hardCaps?: HardCaps;
	readonly spillDir?: string;
	readonly displaySpillDir?: string;
	readonly flat?: boolean;
	readonly sessionStartMs?: number;
	readonly extraAnchorPatterns?: readonly RegExp[];
	readonly forcePruneThinking?: boolean;
	readonly assistMode?: AssistMode;
	readonly foldTruncatedThinking?: boolean;
	readonly streamObserve?: boolean;
}

export interface UserPluginConfig extends RuntimeConfigInput {
	readonly shellPath?: string;
	readonly commandPrefix?: string;
}

export interface RuntimeConfig {
	readonly pressure: number;
	readonly strictness: number;
	readonly model: ModelMetadataLike | undefined;
	readonly ctx: CtxPolicy;
	readonly failFast: FailFastPolicy;
	readonly hardCaps: HardCaps;
	readonly spillDir: string | undefined;
	readonly displaySpillDir: string | undefined;
	readonly flat: boolean;
	readonly sessionStartMs: number | undefined;
	readonly extraAnchorPatterns: readonly RegExp[];
	readonly forcePruneThinking: boolean;
	readonly assistMode: AssistMode;
	readonly foldTruncatedThinking: boolean;
	readonly streamObserve: boolean;
}

export function clampUnit(x: number): number {
	if (!Number.isFinite(x)) return 0;
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	return x;
}

export function sigmoid(x: number): number {
	if (!Number.isFinite(x)) {
		return x > 0 ? 1 : 0;
	}
	if (x >= 0) {
		const e = Math.exp(-x);
		return 1 / (1 + e);
	}
	const e = Math.exp(x);
	return e / (1 + e);
}

function sanitizePositiveFinite(val: number | undefined): number | undefined {
	if (val === undefined || !Number.isFinite(val) || val <= 0) {
		return undefined;
	}
	return val;
}

function sanitizeHardCaps(raw?: HardCaps): HardCaps {
	if (!raw) return {};
	const defaultBashSec = sanitizePositiveFinite(raw.defaultBashSec);
	const maxBashSec = sanitizePositiveFinite(raw.maxBashSec);
	const maxCodemodeMs = sanitizePositiveFinite(raw.maxCodemodeMs);
	const sessionDeadlineSec = sanitizePositiveFinite(raw.sessionDeadlineSec);
	return {
		...(defaultBashSec !== undefined ? { defaultBashSec } : {}),
		...(maxBashSec !== undefined ? { maxBashSec } : {}),
		...(maxCodemodeMs !== undefined ? { maxCodemodeMs } : {}),
		...(sessionDeadlineSec !== undefined ? { sessionDeadlineSec } : {}),
	};
}

export function deriveCtxPolicy(input: {
	readonly contextWindow?: number;
	readonly cost?: ModelCostMetadata;
	readonly pressure?: number;
	readonly effectiveKappa?: number;
}): CtxPolicy {
	const W =
		input.contextWindow !== undefined &&
		Number.isFinite(input.contextWindow) &&
		input.contextWindow > 0
			? input.contextWindow
			: W_REF;
	const p = clampUnit(input.pressure ?? 0.5);

	const cInput = input.cost?.input ?? 0;
	const cCacheReadRaw = input.cost?.cacheRead ?? 0;
	const cCacheRead =
		Number.isFinite(cCacheReadRaw) && cCacheReadRaw >= 0 ? cCacheReadRaw : 0;
	const priceKappa =
		!Number.isFinite(cInput) || cInput <= 0
			? 0
			: clampUnit(1 - cCacheRead / cInput);
	const kappa =
		input.effectiveKappa !== undefined && Number.isFinite(input.effectiveKappa)
			? Math.max(priceKappa, clampUnit(input.effectiveKappa))
			: priceKappa;

	const rawUHigh =
		0.65 + 0.16 * kappa * sigmoid(Math.log(W / W_REF)) - 0.16 * (p - 0.5);
	const uHigh = Math.min(0.85, Math.max(0.5, rawUHigh));

	const rawULow = uHigh - (0.28 + 0.08 * (1 - p));
	const uLow = Math.min(uHigh - 0.12, Math.max(0.25, rawULow));

	const rawBMax = Math.round(B_0 * Math.sqrt(W / W_REF) * (1.3 - 0.6 * p));
	const bMax = Math.min(B_CAP, Math.max(B_MIN, rawBMax));

	const u0 = Math.min(0.85, Math.max(0.4, 0.75 - 0.25 * p));
	const tauU = 0.12;
	const gamma = 0.6;
	const keepRecentTurns = Math.max(2, Math.round(5 - 2 * p));
	const minToolAge = Math.max(2, Math.round(5 - 2 * p));
	const minToolTok = Math.round(800 - 400 * p);
	const bandTokens = (uHigh - uLow) * W;
	const minFloor = Math.max(256, Math.min(12_000, bandTokens * 0.35));
	const minReclaimTok = Math.round(
		Math.max(minFloor, Math.min(80_000, bandTokens * 0.25)),
	);

	return {
		contextWindow: W,
		pressure: p,
		kappa,
		uLow,
		uHigh,
		u0,
		tauU,
		gamma,
		bMin: B_MIN,
		bMax,
		keepRecentTurns,
		minToolAge,
		minToolTok,
		minReclaimTok,
	};
}

export function deriveFailFastPolicy(input: {
	readonly strictness?: number;
	readonly hardCaps?: HardCaps;
}): FailFastPolicy {
	const s = clampUnit(input.strictness ?? 0.3);
	const phiCrit = Number((1.5 + 4.5 * (1 - s)).toFixed(4));
	const wallHazardScale = Number((0.4 + 2.6 * (1 - s)).toFixed(4));
	const priorMeanMs = Math.round(1_200 + 1_600 * (1 - s));
	const priorStdMs = Math.round(3_500 + 5_700 * (1 - s));
	const minSigmaMs = Math.round(1_500 + 2_200 * (1 - s));
	const hardCaps = sanitizeHardCaps(input.hardCaps);

	return {
		strictness: s,
		phiCrit,
		wallHazardScale,
		priorMeanMs,
		priorStdMs,
		minSigmaMs,
		weibullK: 2.0,
		hardCaps,
	};
}

export function resolveRuntimeConfig(
	input: RuntimeConfigInput = {},
): RuntimeConfig {
	const pressure = clampUnit(input.pressure ?? 0.5);
	const strictness = clampUnit(input.strictness ?? 0.3);
	const hardCaps = sanitizeHardCaps(input.hardCaps);
	const ctx = deriveCtxPolicy({
		...(input.model?.contextWindow !== undefined
			? { contextWindow: input.model.contextWindow }
			: {}),
		...(input.model?.cost !== undefined ? { cost: input.model.cost } : {}),
		pressure,
	});
	const failFast = deriveFailFastPolicy({
		strictness,
		hardCaps,
	});

	const assistMode: AssistMode =
		input.assistMode === "shadow" || input.assistMode === "assist"
			? input.assistMode
			: "legacy";

	return {
		pressure,
		strictness,
		model: input.model,
		ctx,
		failFast,
		hardCaps,
		spillDir: input.spillDir?.trim() || undefined,
		displaySpillDir: input.displaySpillDir?.trim() || undefined,
		flat: input.flat === true,
		sessionStartMs: sanitizePositiveFinite(input.sessionStartMs),
		extraAnchorPatterns: input.extraAnchorPatterns
			? [...input.extraAnchorPatterns]
			: [],
		forcePruneThinking: input.forcePruneThinking === true,
		assistMode,
		foldTruncatedThinking: input.foldTruncatedThinking === true,
		streamObserve: input.streamObserve === true,
	};
}

function expandLeadingTilde(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
	return p;
}

export function resolveUserConfigPath(
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	const explicit = env.PI_ADAFASTFAILCPT_CONFIG?.trim();
	if (explicit) {
		const lowered = explicit.toLowerCase();
		if (lowered === "none" || lowered === "off" || lowered === "false") {
			return undefined;
		}
		return path.resolve(expandLeadingTilde(explicit));
	}
	const agentDir =
		env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
	return path.join(expandLeadingTilde(agentDir), "pi-adafastfailcpt.json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseUserPluginConfig(raw: unknown): UserPluginConfig {
	if (!isPlainRecord(raw)) return {};

	let hardCaps: HardCaps | undefined;
	if (isPlainRecord(raw.hardCaps)) {
		const hc = raw.hardCaps;
		const defaultBashSec =
			typeof hc.defaultBashSec === "number"
				? sanitizePositiveFinite(hc.defaultBashSec)
				: undefined;
		const maxBashSec =
			typeof hc.maxBashSec === "number"
				? sanitizePositiveFinite(hc.maxBashSec)
				: undefined;
		const sessionDeadlineSec =
			typeof hc.sessionDeadlineSec === "number"
				? sanitizePositiveFinite(hc.sessionDeadlineSec)
				: undefined;
		const maxCodemodeMs =
			typeof hc.maxCodemodeMs === "number" &&
			Number.isSafeInteger(hc.maxCodemodeMs) &&
			hc.maxCodemodeMs >= 1 &&
			hc.maxCodemodeMs <= 2_147_483_647
				? hc.maxCodemodeMs
				: undefined;
		if (
			defaultBashSec !== undefined ||
			maxBashSec !== undefined ||
			maxCodemodeMs !== undefined ||
			sessionDeadlineSec !== undefined
		) {
			hardCaps = {
				...(defaultBashSec !== undefined ? { defaultBashSec } : {}),
				...(maxBashSec !== undefined ? { maxBashSec } : {}),
				...(maxCodemodeMs !== undefined ? { maxCodemodeMs } : {}),
				...(sessionDeadlineSec !== undefined ? { sessionDeadlineSec } : {}),
			};
		}
	}

	const pressure =
		typeof raw.pressure === "number" && Number.isFinite(raw.pressure)
			? clampUnit(raw.pressure)
			: undefined;
	const strictness =
		typeof raw.strictness === "number" && Number.isFinite(raw.strictness)
			? clampUnit(raw.strictness)
			: undefined;
	const assistMode =
		raw.assistMode === "legacy" ||
		raw.assistMode === "shadow" ||
		raw.assistMode === "assist"
			? raw.assistMode
			: undefined;
	const spillDir =
		typeof raw.spillDir === "string" && raw.spillDir.trim().length > 0
			? raw.spillDir.trim()
			: undefined;
	const displaySpillDir =
		typeof raw.displaySpillDir === "string" &&
		raw.displaySpillDir.trim().length > 0
			? raw.displaySpillDir.trim()
			: undefined;
	const shellPath =
		typeof raw.shellPath === "string" && raw.shellPath.trim().length > 0
			? raw.shellPath.trim()
			: undefined;
	const commandPrefix =
		typeof raw.commandPrefix === "string" ? raw.commandPrefix : undefined;

	return {
		...(pressure !== undefined ? { pressure } : {}),
		...(strictness !== undefined ? { strictness } : {}),
		...(hardCaps !== undefined ? { hardCaps } : {}),
		...(spillDir !== undefined ? { spillDir } : {}),
		...(displaySpillDir !== undefined ? { displaySpillDir } : {}),
		...(typeof raw.flat === "boolean" ? { flat: raw.flat } : {}),
		...(typeof raw.forcePruneThinking === "boolean"
			? { forcePruneThinking: raw.forcePruneThinking }
			: {}),
		...(assistMode !== undefined ? { assistMode } : {}),
		...(typeof raw.foldTruncatedThinking === "boolean"
			? { foldTruncatedThinking: raw.foldTruncatedThinking }
			: {}),
		...(typeof raw.streamObserve === "boolean"
			? { streamObserve: raw.streamObserve }
			: {}),
		...(shellPath !== undefined ? { shellPath } : {}),
		...(commandPrefix !== undefined ? { commandPrefix } : {}),
	};
}

export function loadUserPluginConfig(
	env: Readonly<Record<string, string | undefined>> = process.env,
): UserPluginConfig {
	const cfgPath = resolveUserConfigPath(env);
	if (!cfgPath) return {};
	let text: string;
	try {
		text = readFileSync(cfgPath, "utf8");
	} catch {
		return {};
	}
	const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
	if (body.trim() === "") return {};
	try {
		return parseUserPluginConfig(JSON.parse(body));
	} catch {
		return {};
	}
}
