// L3: Standalone Pi ExtensionAPI plugin for adaptive context-SNR admission,
// hysteresis epoch compaction, and opt-in NL recovery.
// Module deps: mod.config, mod.admission, mod.epoch ONLY (NO mod.telemetry or mod.spill!).

import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
} from "../core/config.ts";
import { admitMixedToolBlocks, admitToolOutput } from "../engines/admission.ts";
import {
	type AssistantMessageLike,
	type BoundaryDraftEntry,
	estimateMessageTokens,
	type NlWrapupState,
	type ProjectedEntryLike,
	planTurnBoundary,
	type TelemetryState,
} from "../engines/epoch.ts";

export interface PiFlagConfig {
	readonly description?: string;
	readonly type: "boolean" | "string";
	readonly default?: boolean | string;
}

export interface PiExtensionContextLike {
	readonly model?: ModelMetadataLike;
	readonly cwd?: string;
	readonly hasUI?: boolean;
	readonly mode?: string;
	readonly sessionManager?: {
		readonly getSessionId?: () => string | undefined;
	};
	readonly getContextUsage?: () =>
		| {
				readonly tokens: number | null;
				readonly contextWindow: number;
				readonly percent: number | null;
		  }
		| undefined;
}

export interface PiToolResultEventLike {
	readonly toolName?: string;
	readonly toolCallId: string;
	readonly parentToolCallId?: string;
	readonly isError?: boolean;
	readonly content: readonly {
		readonly type: string;
		readonly text?: string;
		readonly [key: string]: unknown;
	}[];
	readonly details?: unknown;
	readonly structuredContent?: Record<string, unknown>;
}

export interface PiTurnEndEventLike {
	readonly outcome?: string;
	readonly message: {
		readonly role: string;
		readonly stopReason?: string;
		readonly content?: readonly {
			readonly type: string;
			readonly [key: string]: unknown;
		}[];
		readonly usage?: {
			readonly input?: number;
			readonly cacheRead?: number;
			readonly cacheWrite?: number;
			readonly output?: number;
		};
	};
	readonly toolResults: readonly {
		readonly content?:
			| string
			| readonly {
					readonly type: string;
					readonly text?: string;
					readonly [key: string]: unknown;
			  }[];
	}[];
	readonly entries: readonly unknown[];
	readonly continue: boolean;
	readonly context: {
		readonly contextEntries: readonly ProjectedEntryLike[];
	};
}

export interface PiExtensionApiLike {
	on: (
		event: string,
		handler: (event: unknown, ctx: PiExtensionContextLike) => unknown,
	) => unknown;
	registerFlag: (name: string, options: PiFlagConfig) => void;
	getFlag: (name: string) => boolean | string | undefined;
	appendEntry?: (customType: string, data?: unknown) => void;
}

export interface CtxPluginState {
	turnIndex: number;
	epoch: number;
	sessionStartMs: number;
	sessionId: string;
	currentModel: ModelMetadataLike | undefined;
	config: RuntimeConfig;
	telemetryState: TelemetryState | undefined;
	nlState: NlWrapupState;
	prevPromptTok: number;
	pendingDeltaChars: number;
	accChars: number;
	telemetryBaselineValid: boolean;
	inTurn: boolean;
	pendingInputForNextBoundary: boolean;
	prevContextEntriesCount: number;
	readonly cmdSigByCallId: Map<string, string>;
}

const MAX_CMD_SIG_ENTRIES = 256;

function makeInstanceSessionId(): string {
	return `inst_${process.pid.toString(36)}_${randomBytes(4).toString("hex")}`;
}

function resolveSessionId(
	ctx: PiExtensionContextLike | undefined,
	state: CtxPluginState,
): string {
	const raw = ctx?.sessionManager?.getSessionId?.();
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length > 0) {
			state.sessionId = trimmed;
		}
	}
	return state.sessionId;
}

function parseOptionalNumberFlag(
	raw: boolean | string | undefined,
	fallback: number,
): number {
	if (typeof raw !== "string") return fallback;
	const n = Number(raw.trim());
	return Number.isFinite(n) ? n : fallback;
}

function extractTextFromParts(
	content:
		| string
		| readonly { readonly type: string; readonly text?: string }[]
		| undefined,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((p) => p.type === "text" && typeof p.text === "string")
		.map((p) => p.text ?? "")
		.join("\n");
}

function hasNonTextParts(
	content: string | readonly { readonly type: string }[] | undefined,
): boolean {
	return Array.isArray(content) && content.some((p) => p.type !== "text");
}

export function registerCtxFlags(
	pi: PiExtensionApiLike,
	defaults?: RuntimeConfigInput,
): void {
	const pressureDefault =
		defaults?.pressure !== undefined && Number.isFinite(defaults.pressure)
			? String(defaults.pressure)
			: "0.5";
	const spillDefault = defaults?.spillDir?.trim();
	pi.registerFlag("ctx-pressure", {
		description: "Dimensionless context compression pressure knob in [0, 1]",
		type: "string",
		default: pressureDefault,
	});
	pi.registerFlag("ctx-force-prune-thinking", {
		description:
			"Allow stripping historical thinking blocks even on signature-required models",
		type: "boolean",
		default: defaults?.forcePruneThinking === true,
	});
	pi.registerFlag("ctx-spill-dir", {
		description: "Optional directory for atomic pass-by-pointer spill files",
		type: "string",
		...(spillDefault ? { default: spillDefault } : {}),
	});
}

export function readModelContext(
	ctx: PiExtensionContextLike | undefined,
	fallbackModel?: ModelMetadataLike,
): ModelMetadataLike | undefined {
	const raw = ctx?.model ?? fallbackModel;
	if (!raw) return undefined;
	return {
		...(raw.id !== undefined ? { id: raw.id } : {}),
		...(raw.provider !== undefined ? { provider: raw.provider } : {}),
		...(raw.api !== undefined ? { api: raw.api } : {}),
		...(raw.contextWindow !== undefined
			? { contextWindow: raw.contextWindow }
			: {}),
		...(raw.cost !== undefined ? { cost: raw.cost } : {}),
		...(raw.compat !== undefined ? { compat: raw.compat } : {}),
	};
}

export function handleToolResult(
	event: PiToolResultEventLike,
	ctx: PiExtensionContextLike | undefined,
	state: CtxPluginState,
):
	| {
			readonly content: readonly Record<string, unknown>[];
			readonly details?: unknown;
			readonly structuredContent?: Record<string, unknown>;
	  }
	| undefined {
	// Always consume & delete the stored command signature before any early return.
	const cmdSig = state.cmdSigByCallId.get(event.toolCallId) ?? "";
	state.cmdSigByCallId.delete(event.toolCallId);

	if (event.parentToolCallId !== undefined) return undefined;
	const hasText = event.content.some((p) => p.type === "text");
	if (!hasText) return undefined;

	const model = readModelContext(ctx, state.currentModel);
	if (model) {
		state.currentModel = model;
		state.config = resolveRuntimeConfig({
			pressure: state.config.pressure,
			strictness: state.config.strictness,
			model,
			hardCaps: state.config.hardCaps,
			...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
			...(state.config.displaySpillDir
				? { displaySpillDir: state.config.displaySpillDir }
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
			forcePruneThinking: state.config.forcePruneThinking,
		});
	}

	const usageTokens = ctx?.getContextUsage?.()?.tokens;
	const estTok =
		typeof usageTokens === "number" && Number.isFinite(usageTokens)
			? usageTokens
			: state.prevPromptTok;
	const occupancy =
		state.config.ctx.contextWindow > 0
			? Math.min(1, Math.max(0, estTok / state.config.ctx.contextWindow))
			: 0;

	const sessionId = resolveSessionId(ctx, state);
	const rawStructured = event.structuredContent;
	const exitCode =
		typeof rawStructured?.exit_code === "number"
			? rawStructured.exit_code
			: event.isError
				? 1
				: 0;

	const hasNonText = event.content.some((p) => p.type !== "text");
	if (hasNonText) {
		const mixed = admitMixedToolBlocks({
			blocks: event.content,
			turnIndex: state.turnIndex,
			callId: event.toolCallId,
			policy: state.config.ctx,
			occupancy,
			...(state.telemetryState ? { rhoHat: state.telemetryState.rhoHat } : {}),
			exitCode,
			cmdSig,
			sessionId,
			...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
			...(state.config.displaySpillDir
				? { displayDir: state.config.displaySpillDir }
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
		});
		if (!mixed.spilled) return undefined;
		return {
			content: mixed.blocks,
			...(event.details !== undefined ? { details: event.details } : {}),
			...(rawStructured !== undefined
				? { structuredContent: rawStructured }
				: {}),
		};
	}

	const combined = event.content
		.filter((p) => p.type === "text")
		.map((p) => (typeof p.text === "string" ? p.text : ""))
		.join("\n");

	const admitted = admitToolOutput({
		rawText: combined,
		turnIndex: state.turnIndex,
		callId: event.toolCallId,
		policy: state.config.ctx,
		occupancy,
		...(state.telemetryState ? { rhoHat: state.telemetryState.rhoHat } : {}),
		exitCode,
		cmdSig,
		sessionId,
		...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
		...(state.config.displaySpillDir
			? { displayDir: state.config.displaySpillDir }
			: {}),
		extraAnchorPatterns: state.config.extraAnchorPatterns,
	});
	if (!admitted.spilled) return undefined;

	const nextStructured =
		rawStructured && typeof rawStructured.output === "string"
			? { ...rawStructured, output: admitted.text }
			: rawStructured;
	return {
		content: [{ type: "text", text: admitted.text }],
		...(event.details !== undefined ? { details: event.details } : {}),
		...(nextStructured !== undefined
			? { structuredContent: nextStructured }
			: {}),
	};
}

export function handleTurnEnd(
	event: PiTurnEndEventLike,
	ctx: PiExtensionContextLike | undefined,
	state: CtxPluginState,
):
	| {
			readonly entries: readonly unknown[];
			readonly continue: boolean;
	  }
	| undefined {
	const hadQueuedInput = state.pendingInputForNextBoundary;
	state.pendingInputForNextBoundary = false;
	state.inTurn = false;
	const ctxEntriesCount = event.context.contextEntries.length;
	const externallyShrank =
		state.prevContextEntriesCount > 0 &&
		ctxEntriesCount < state.prevContextEntriesCount;

	if (event.outcome === "aborted" || event.outcome === "error") {
		state.telemetryBaselineValid = false;
		state.pendingDeltaChars = 0;
		state.accChars = 0;
		state.prevContextEntriesCount = ctxEntriesCount;
		return undefined;
	}

	const model = readModelContext(ctx, state.currentModel);
	if (model) {
		state.currentModel = model;
	}
	const sessionId = resolveSessionId(ctx, state);

	const usage = event.message.usage;
	const promptTok = usage
		? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
		: 0;
	const outputTok = usage?.output ?? 0;
	const cacheHitRatio =
		promptTok > 0 && usage?.cacheRead !== undefined
			? Math.min(1, Math.max(0, usage.cacheRead / promptTok))
			: undefined;

	// Causal pairing: current promptTok reflects turn k-1's post-admission toolResults.
	const deltaTok =
		!externallyShrank &&
		state.telemetryBaselineValid &&
		state.prevPromptTok > 0 &&
		promptTok > state.prevPromptTok
			? promptTok - state.prevPromptTok
			: undefined;
	const deltaChars =
		deltaTok !== undefined && state.pendingDeltaChars >= 100
			? state.pendingDeltaChars
			: undefined;

	const rhoForEst = state.telemetryState?.rhoHat ?? 0.42;
	let turnToolChars = 0;
	let turnToolTok = 0;
	for (const tr of event.toolResults) {
		turnToolChars += extractTextFromParts(tr.content).length;
		turnToolTok += estimateMessageTokens(
			{
				role: "toolResult",
				...(tr.content !== undefined ? { content: tr.content } : {}),
			},
			rhoForEst,
		);
	}
	const currentTok = promptTok + outputTok + turnToolTok;

	const willContinue = event.toolResults.length > 0 || event.continue;
	const plan = planTurnBoundary({
		entries: event.context.contextEntries,
		message: event.message as unknown as AssistantMessageLike,
		epoch: state.epoch,
		currentTok,
		...(model ? { model } : {}),
		pressure: state.config.pressure,
		forcePruneThinking: state.config.forcePruneThinking,
		...(state.telemetryState ? { telemetryState: state.telemetryState } : {}),
		...(deltaTok !== undefined ? { deltaTok } : {}),
		...(deltaChars !== undefined ? { deltaChars } : {}),
		...(cacheHitRatio !== undefined ? { cacheHitRatio } : {}),
		nlState: state.nlState,
		nowMs: Date.now(),
		sessionStartMs: state.sessionStartMs,
		...(state.config.hardCaps.sessionDeadlineSec !== undefined
			? { sessionDeadlineSec: state.config.hardCaps.sessionDeadlineSec }
			: {}),
		...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
		...(state.config.displaySpillDir
			? { displayDir: state.config.displaySpillDir }
			: {}),
		sessionId,
		extraAnchorPatterns: state.config.extraAnchorPatterns,
		willContinue,
	});

	state.telemetryState = plan.telemetryState;
	state.nlState = plan.wrapupDecision.state;
	const hasNonTextInTurn =
		event.toolResults.some((tr) => hasNonTextParts(tr.content)) ||
		(Array.isArray(event.message.content) &&
			event.message.content.some(
				(b) => b.type === "image" || b.type === "audio",
			));
	state.prevPromptTok = promptTok + outputTok;
	state.prevContextEntriesCount = ctxEntriesCount;
	const cleanContinuation =
		!hadQueuedInput &&
		!externallyShrank &&
		!hasNonTextInTurn &&
		promptTok > 0 &&
		event.entries.length === 0 &&
		!plan.compactionPlan.triggered &&
		plan.draftEntries.length === 0 &&
		event.toolResults.length > 0;
	state.pendingDeltaChars = cleanContinuation ? turnToolChars : 0;
	state.accChars = state.pendingDeltaChars;
	state.telemetryBaselineValid = cleanContinuation;
	if (plan.compactionPlan.triggered) {
		state.epoch = plan.compactionPlan.epoch;
	}
	state.config = resolveRuntimeConfig({
		pressure: state.config.pressure,
		strictness: state.config.strictness,
		...(model ? { model } : {}),
		hardCaps: state.config.hardCaps,
		...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
		...(state.config.displaySpillDir
			? { displaySpillDir: state.config.displaySpillDir }
			: {}),
		extraAnchorPatterns: state.config.extraAnchorPatterns,
		forcePruneThinking: state.config.forcePruneThinking,
	});

	const draftEntries: readonly BoundaryDraftEntry[] = plan.draftEntries;
	if (draftEntries.length === 0 && !plan.continue) {
		return undefined;
	}
	return {
		entries: [...event.entries, ...draftEntries],
		continue: plan.continue || event.continue,
	};
}

export function ctxSnrPlugin(
	pi: PiExtensionApiLike,
	initialConfig?: RuntimeConfigInput,
): CtxPluginState {
	registerCtxFlags(pi, initialConfig);

	const buildConfig = (
		model?: ModelMetadataLike,
		fallback?: RuntimeConfigInput,
	): RuntimeConfig => {
		const flagPressure = parseOptionalNumberFlag(
			pi.getFlag("ctx-pressure"),
			fallback?.pressure ?? 0.5,
		);
		const rawForce = pi.getFlag("ctx-force-prune-thinking");
		const forcePruneThinking =
			typeof rawForce === "boolean"
				? rawForce
				: fallback?.forcePruneThinking === true;
		const flagSpill = pi.getFlag("ctx-spill-dir");
		const spillDir =
			(typeof flagSpill === "string" && flagSpill.trim()) ||
			fallback?.spillDir ||
			path.join(os.tmpdir(), "pi-adafastfailcpt");
		return resolveRuntimeConfig({
			...fallback,
			pressure: flagPressure,
			forcePruneThinking,
			...(spillDir ? { spillDir } : {}),
			...(model ? { model } : {}),
		});
	};

	const state: CtxPluginState = {
		turnIndex: 0,
		epoch: 0,
		sessionStartMs: Date.now(),
		sessionId: makeInstanceSessionId(),
		currentModel: initialConfig?.model,
		config: buildConfig(initialConfig?.model, initialConfig),
		telemetryState: undefined,
		nlState: { phase: "ACTIVE", incidentRecoveries: 0 },
		prevPromptTok: 0,
		pendingDeltaChars: 0,
		accChars: 0,
		telemetryBaselineValid: false,
		inTurn: false,
		pendingInputForNextBoundary: false,
		prevContextEntriesCount: 0,
		cmdSigByCallId: new Map(),
	};

	const persistState = (reason: string): void => {
		pi.appendEntry?.("pi-adafastfailcpt:ctx-state", {
			reason,
			pressure: state.config.pressure,
			modelId: state.currentModel?.id,
			provider: state.currentModel?.provider,
			contextWindow: state.config.ctx.contextWindow,
			uHigh: state.config.ctx.uHigh,
			uLow: state.config.ctx.uLow,
			bMax: state.config.ctx.bMax,
			epoch: state.epoch,
		});
	};

	pi.on("session_start", (_event, ctx) => {
		state.turnIndex = 0;
		state.epoch = 0;
		state.sessionStartMs = Date.now();
		state.sessionId = makeInstanceSessionId();
		resolveSessionId(ctx, state);
		state.telemetryState = undefined;
		state.nlState = { phase: "ACTIVE", incidentRecoveries: 0 };
		state.prevPromptTok = 0;
		state.pendingDeltaChars = 0;
		state.accChars = 0;
		state.telemetryBaselineValid = false;
		state.inTurn = false;
		state.pendingInputForNextBoundary = false;
		state.prevContextEntriesCount = 0;
		state.cmdSigByCallId.clear();
		state.currentModel = readModelContext(ctx, initialConfig?.model);
		state.config = buildConfig(state.currentModel, initialConfig);
		persistState("session_start");
	});

	const refreshLiveFlags = (modelOverride?: ModelMetadataLike): void => {
		const nextModel = modelOverride ?? state.currentModel;
		state.currentModel = nextModel;
		state.config = buildConfig(nextModel, {
			...initialConfig,
			pressure: initialConfig?.pressure ?? state.config.pressure,
			hardCaps: state.config.hardCaps,
			...(initialConfig?.spillDir
				? { spillDir: initialConfig.spillDir }
				: state.config.spillDir
					? { spillDir: state.config.spillDir }
					: {}),
			...(state.config.displaySpillDir
				? { displaySpillDir: state.config.displaySpillDir }
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
			...(initialConfig?.forcePruneThinking !== undefined
				? { forcePruneThinking: initialConfig.forcePruneThinking }
				: {}),
		});
	};

	pi.on("model_select", (event, ctx) => {
		const ev = event as { model?: ModelMetadataLike };
		const nextModel = ev.model ?? readModelContext(ctx, state.currentModel);
		state.telemetryBaselineValid = false;
		state.pendingDeltaChars = 0;
		state.accChars = 0;
		refreshLiveFlags(nextModel);
		persistState("model_select");
	});

	// Read-only hook: invalidate causal delta baseline on user interjection.
	pi.on("input", (event) => {
		const ev = event as { streamingBehavior?: string } | undefined;
		state.telemetryBaselineValid = false;
		state.pendingDeltaChars = 0;
		state.accChars = 0;
		if (
			state.inTurn ||
			ev?.streamingBehavior === "steer" ||
			ev?.streamingBehavior === "followUp"
		) {
			state.pendingInputForNextBoundary = true;
		}
		return undefined;
	});

	pi.on("turn_start", (event, ctx) => {
		const ev = event as { turnIndex?: number };
		state.turnIndex = ev.turnIndex ?? state.turnIndex;
		state.inTurn = true;
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
	});

	pi.on("tool_call", (event) => {
		const ev = event as {
			toolCallId?: string;
			parentToolCallId?: string;
			input?: Record<string, unknown>;
		};
		if (ev.parentToolCallId !== undefined) return undefined;
		const input = ev.input;
		if (!input || !ev.toolCallId) return undefined;
		const rawSig =
			typeof input.command === "string"
				? input.command
				: typeof input.path === "string"
					? input.path
					: typeof input.code === "string"
						? input.code.slice(0, 120)
						: "";
		if (rawSig) {
			if (
				!state.cmdSigByCallId.has(ev.toolCallId) &&
				state.cmdSigByCallId.size >= MAX_CMD_SIG_ENTRIES
			) {
				const oldestKey = state.cmdSigByCallId.keys().next().value;
				if (oldestKey !== undefined) {
					state.cmdSigByCallId.delete(oldestKey);
				}
			}
			state.cmdSigByCallId.set(ev.toolCallId, rawSig);
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
		return handleToolResult(event as PiToolResultEventLike, ctx, state);
	});

	pi.on("turn_end", (event, ctx) => {
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
		return handleTurnEnd(event as PiTurnEndEventLike, ctx, state);
	});

	return state;
}

export default function defaultCtxSnrPlugin(pi: PiExtensionApiLike): void {
	ctxSnrPlugin(pi);
}
