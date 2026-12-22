// L3: Standalone Pi ExtensionAPI plugin for adaptive context-SNR admission,
// hysteresis epoch compaction, and opt-in NL recovery.
// Module deps: mod.config, mod.admission, mod.epoch ONLY (NO mod.telemetry or mod.spill!).

import os from "node:os";
import path from "node:path";
import {
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
} from "../core/config.ts";
import { admitToolOutput } from "../engines/admission.ts";
import {
	type AssistantMessageLike,
	type BoundaryDraftEntry,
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
	readonly getContextUsage?: () => {
		readonly tokens: number | null;
		readonly contextWindow: number;
		readonly percent: number | null;
	};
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
			| readonly { readonly type: string; readonly text?: string }[];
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
	currentModel: ModelMetadataLike | undefined;
	config: RuntimeConfig;
	telemetryState: TelemetryState | undefined;
	nlState: NlWrapupState;
	prevPromptTok: number;
	accChars: number;
	readonly cmdSigByCallId: Map<string, string>;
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

export function registerCtxFlags(pi: PiExtensionApiLike): void {
	pi.registerFlag("ctx-pressure", {
		description: "Dimensionless context compression pressure knob in [0, 1]",
		type: "string",
		default: "0.5",
	});
	pi.registerFlag("ctx-force-prune-thinking", {
		description:
			"Allow stripping historical thinking blocks even on signature-required models",
		type: "boolean",
		default: false,
	});
	pi.registerFlag("ctx-spill-dir", {
		description: "Optional directory for atomic pass-by-pointer spill files",
		type: "string",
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
	if (event.parentToolCallId !== undefined) return undefined;
	const textParts = event.content.filter((p) => p.type === "text");
	if (textParts.length === 0) return undefined;
	const combined = textParts
		.map((p) => (typeof p.text === "string" ? p.text : ""))
		.join("\n");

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

	const cmdSig = state.cmdSigByCallId.get(event.toolCallId) ?? "";
	state.cmdSigByCallId.delete(event.toolCallId);
	state.accChars += combined.length;

	const rawStructured = event.structuredContent;
	const exitCode =
		typeof rawStructured?.exit_code === "number"
			? rawStructured.exit_code
			: event.isError
				? 1
				: 0;

	const admitted = admitToolOutput({
		rawText: combined,
		turnIndex: state.turnIndex,
		callId: event.toolCallId,
		...(event.parentToolCallId !== undefined
			? { parentToolCallId: event.parentToolCallId }
			: {}),
		policy: state.config.ctx,
		occupancy,
		...(state.telemetryState ? { rhoHat: state.telemetryState.rhoHat } : {}),
		exitCode,
		cmdSig,
		...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
		...(state.config.displaySpillDir
			? { displayDir: state.config.displaySpillDir }
			: {}),
		extraAnchorPatterns: state.config.extraAnchorPatterns,
	});
	if (!admitted.spilled) return undefined;

	const nonText = event.content.filter((p) => p.type !== "text");
	const nextStructured =
		rawStructured && typeof rawStructured.output === "string"
			? { ...rawStructured, output: admitted.text }
			: rawStructured;
	return {
		content: [{ type: "text", text: admitted.text }, ...nonText],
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
	if (event.outcome === "aborted" || event.outcome === "error") {
		return undefined;
	}

	const model = readModelContext(ctx, state.currentModel);
	if (model) {
		state.currentModel = model;
	}

	const usage = event.message.usage;
	const promptTok = usage
		? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
		: 0;
	const outputTok = usage?.output ?? 0;
	const cacheHitRatio =
		promptTok > 0 && usage?.cacheRead !== undefined
			? Math.min(1, Math.max(0, usage.cacheRead / promptTok))
			: undefined;

	const deltaTok =
		state.prevPromptTok > 0 && promptTok > state.prevPromptTok
			? promptTok - state.prevPromptTok
			: undefined;
	const deltaChars =
		deltaTok !== undefined && state.accChars >= 100
			? state.accChars
			: undefined;

	let turnToolChars = 0;
	for (const tr of event.toolResults) {
		turnToolChars += extractTextFromParts(tr.content).length;
	}
	const rhoForEst = state.telemetryState?.rhoHat ?? 0.42;
	const currentTok =
		promptTok + outputTok + Math.ceil(turnToolChars * rhoForEst);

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
		extraAnchorPatterns: state.config.extraAnchorPatterns,
		willContinue,
	});

	state.telemetryState = plan.telemetryState;
	state.nlState = plan.wrapupDecision.state;
	state.prevPromptTok = promptTok + outputTok;
	state.accChars = 0;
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
	registerCtxFlags(pi);

	const buildConfig = (
		model?: ModelMetadataLike,
		fallback?: RuntimeConfigInput,
	): RuntimeConfig => {
		const flagPressure = parseOptionalNumberFlag(
			pi.getFlag("ctx-pressure"),
			fallback?.pressure ?? 0.5,
		);
		const flagForce = pi.getFlag("ctx-force-prune-thinking") === true;
		const flagSpill = pi.getFlag("ctx-spill-dir");
		const spillDir =
			(typeof flagSpill === "string" && flagSpill.trim()) ||
			fallback?.spillDir ||
			path.join(os.tmpdir(), "pi-adafastfailcpt");
		return resolveRuntimeConfig({
			...fallback,
			pressure: flagPressure,
			forcePruneThinking: flagForce || fallback?.forcePruneThinking === true,
			...(spillDir ? { spillDir } : {}),
			...(model ? { model } : {}),
		});
	};

	const state: CtxPluginState = {
		turnIndex: 0,
		epoch: 0,
		sessionStartMs: Date.now(),
		currentModel: initialConfig?.model,
		config: buildConfig(initialConfig?.model, initialConfig),
		telemetryState: undefined,
		nlState: { phase: "ACTIVE", incidentRecoveries: 0 },
		prevPromptTok: 0,
		accChars: 0,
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
		state.telemetryState = undefined;
		state.nlState = { phase: "ACTIVE", incidentRecoveries: 0 };
		state.prevPromptTok = 0;
		state.accChars = 0;
		state.cmdSigByCallId.clear();
		state.currentModel = readModelContext(ctx, initialConfig?.model);
		state.config = buildConfig(state.currentModel, initialConfig);
		persistState("session_start");
	});

	pi.on("model_select", (event, ctx) => {
		const ev = event as { model?: ModelMetadataLike };
		const nextModel = ev.model ?? readModelContext(ctx, state.currentModel);
		state.currentModel = nextModel;
		state.config = buildConfig(nextModel, {
			...initialConfig,
			pressure: state.config.pressure,
			hardCaps: state.config.hardCaps,
			...(state.config.spillDir ? { spillDir: state.config.spillDir } : {}),
			...(state.config.displaySpillDir
				? { displaySpillDir: state.config.displaySpillDir }
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
			forcePruneThinking: state.config.forcePruneThinking,
		});
		persistState("model_select");
	});

	pi.on("turn_start", (event) => {
		const ev = event as { turnIndex?: number };
		state.turnIndex = ev.turnIndex ?? state.turnIndex;
	});

	pi.on("tool_call", (event) => {
		const ev = event as {
			toolCallId?: string;
			input?: Record<string, unknown>;
		};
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
			state.cmdSigByCallId.set(ev.toolCallId, rawSig);
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) =>
		handleToolResult(event as PiToolResultEventLike, ctx, state),
	);

	pi.on("turn_end", (event, ctx) =>
		handleTurnEnd(event as PiTurnEndEventLike, ctx, state),
	);

	return state;
}

export default function defaultCtxSnrPlugin(pi: PiExtensionApiLike): void {
	ctxSnrPlugin(pi);
}
