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
		readonly getBranch?: () => readonly unknown[];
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
	lastPromptTok: number;
	turnAddedTok: number;
	turnStartUsageTok: number;
	pendingDeltaChars: number;
	accChars: number;
	telemetryBaselineValid: boolean;
	inTurn: boolean;
	pendingInputForNextBoundary: boolean;
	prevContextEntriesCount: number;
	readonly cmdSigByCallId: Map<string, string>;
}

const MAX_CMD_SIG_ENTRIES = 256;
const lastProjectionSigByState = new WeakMap<CtxPluginState, string>();
const projectionGenByState = new WeakMap<CtxPluginState, number>();

function invalidateProjection(
	state: CtxPluginState,
	opts?: {
		readonly nextPromptTok?: number;
		readonly clearTurnAdded?: boolean;
	},
): void {
	const nextGen = (projectionGenByState.get(state) ?? 0) + 1;
	projectionGenByState.set(state, nextGen);
	lastProjectionSigByState.delete(state);
	state.telemetryBaselineValid = false;
	state.pendingDeltaChars = 0;
	state.accChars = 0;
	if (opts?.clearTurnAdded !== false) {
		state.turnAddedTok = 0;
	}
	if (
		opts?.nextPromptTok !== undefined &&
		Number.isFinite(opts.nextPromptTok)
	) {
		const tok = Math.max(0, opts.nextPromptTok);
		state.prevPromptTok = tok;
		state.lastPromptTok = tok;
		state.turnStartUsageTok = tok;
	}
}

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

export function reconstructBranchTokens(
	branch: readonly unknown[] | undefined,
	rhoHat = 0.42,
): number {
	if (!Array.isArray(branch) || branch.length === 0) return 0;

	// Replicate Pi 1.11.0 buildContextEntries compaction semantics: find the latest
	// compaction entry, include its summary, retain entries from firstKeptEntryId
	// through the compaction entry (excluding older compactions & pre-compaction
	// system messages), plus all entries after the compaction.
	let latestCompactionIdx = -1;
	let firstKeptEntryId: string | undefined;
	for (let i = branch.length - 1; i >= 0; i -= 1) {
		const raw = branch[i];
		if (typeof raw !== "object" || raw === null) continue;
		const e = raw as {
			readonly type?: unknown;
			readonly firstKeptEntryId?: unknown;
		};
		if (e.type === "compaction") {
			latestCompactionIdx = i;
			firstKeptEntryId =
				typeof e.firstKeptEntryId === "string" ? e.firstKeptEntryId : undefined;
			break;
		}
	}

	const visibleEntries: unknown[] = [];
	if (latestCompactionIdx === -1) {
		for (const raw of branch) visibleEntries.push(raw);
	} else {
		const comp = branch[latestCompactionIdx];
		visibleEntries.push(comp);
		let foundFirstKept = false;
		if (firstKeptEntryId) {
			for (let i = 0; i < latestCompactionIdx; i += 1) {
				const raw = branch[i];
				if (typeof raw !== "object" || raw === null) continue;
				const e = raw as {
					readonly id?: unknown;
					readonly type?: unknown;
					readonly message?: { readonly role?: unknown };
				};
				if (e.id === firstKeptEntryId) {
					foundFirstKept = true;
				}
				if (
					foundFirstKept &&
					e.type !== "compaction" &&
					!(e.type === "message" && e.message?.role === "system")
				) {
					visibleEntries.push(raw);
				}
			}
		}
		for (let i = latestCompactionIdx + 1; i < branch.length; i += 1) {
			visibleEntries.push(branch[i]);
		}
	}

	const editsByTarget = new Map<
		string,
		readonly Record<string, unknown>[] | null
	>();
	for (const raw of visibleEntries) {
		if (typeof raw !== "object" || raw === null) continue;
		const e = raw as {
			readonly type?: unknown;
			readonly targetId?: unknown;
			readonly replacement?: { readonly content?: unknown } | null;
		};
		if (e.type === "context_edit" && typeof e.targetId === "string") {
			if (e.replacement === null) {
				editsByTarget.set(e.targetId, null);
			} else if (
				e.replacement &&
				typeof e.replacement === "object" &&
				Array.isArray(e.replacement.content)
			) {
				editsByTarget.set(
					e.targetId,
					e.replacement.content as readonly Record<string, unknown>[],
				);
			}
		}
	}
	let total = 0;
	for (const raw of visibleEntries) {
		if (typeof raw !== "object" || raw === null) continue;
		const e = raw as {
			readonly id?: unknown;
			readonly type?: unknown;
			readonly summary?: unknown;
			readonly content?: unknown;
			readonly message?: {
				readonly role?: unknown;
				readonly content?: unknown;
			};
		};
		const id = typeof e.id === "string" ? e.id : "";
		if (
			(e.type === "compaction" || e.type === "branch_summary") &&
			typeof e.summary === "string"
		) {
			total += estimateMessageTokens(
				{ role: "custom", content: e.summary },
				rhoHat,
			);
			continue;
		}
		if (e.type === "custom_message" && typeof e.content === "string") {
			total += estimateMessageTokens(
				{ role: "custom", content: e.content },
				rhoHat,
			);
			continue;
		}
		if (e.type !== "message" || !e.message || typeof e.message !== "object") {
			continue;
		}
		const role = typeof e.message.role === "string" ? e.message.role : "";
		if (id && editsByTarget.has(id)) {
			const repl = editsByTarget.get(id);
			if (repl === null) continue;
			total += estimateMessageTokens(
				{
					role,
					content: repl as unknown as readonly {
						readonly type: string;
						readonly text?: string;
						readonly thinking?: string;
						readonly [key: string]: unknown;
					}[],
				},
				rhoHat,
			);
			continue;
		}
		total += estimateMessageTokens(
			{
				role,
				content: e.message.content as
					| string
					| readonly {
							readonly type: string;
							readonly text?: string;
							readonly thinking?: string;
							readonly [key: string]: unknown;
					  }[]
					| undefined,
			},
			rhoHat,
		);
	}
	return total;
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
	const hasNonText = hasNonTextParts(event.content);
	if (!hasText) {
		// Still account for image/audio-only tool results in intra-turn occupancy.
		if (hasNonText) {
			const rhoForNonText = state.telemetryState?.rhoHat ?? 0.42;
			state.turnAddedTok += estimateMessageTokens(
				{
					role: "toolResult",
					content: event.content as unknown as readonly {
						readonly type: string;
						readonly text?: string;
						readonly thinking?: string;
						readonly [key: string]: unknown;
					}[],
				},
				rhoForNonText,
			);
		}
		return undefined;
	}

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
			flat: state.config.flat,
			...(state.config.sessionStartMs !== undefined
				? { sessionStartMs: state.config.sessionStartMs }
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
			forcePruneThinking: state.config.forcePruneThinking,
		});
	}

	const usageTokens = ctx?.getContextUsage?.()?.tokens;
	const hasLiveUsage =
		typeof usageTokens === "number" &&
		Number.isFinite(usageTokens) &&
		usageTokens > 0;
	const baseTok = hasLiveUsage
		? Math.max(usageTokens, state.lastPromptTok)
		: state.lastPromptTok;
	const usageAdvance =
		hasLiveUsage && usageTokens > state.turnStartUsageTok
			? usageTokens - state.turnStartUsageTok
			: 0;
	const estTok = baseTok + Math.max(0, state.turnAddedTok - usageAdvance);
	const occupancy =
		state.config.ctx.contextWindow > 0
			? Math.min(1, Math.max(0, estTok / state.config.ctx.contextWindow))
			: 0;

	const rhoForEst = state.telemetryState?.rhoHat ?? 0.42;
	const sessionId = resolveSessionId(ctx, state);
	const rawStructured = event.structuredContent;
	const exitCode =
		typeof rawStructured?.exit_code === "number"
			? rawStructured.exit_code
			: event.isError
				? 1
				: 0;

	if (hasNonText) {
		const origJoinedText = event.content
			.filter((p) => p.type === "text")
			.map((p) => (typeof p.text === "string" ? p.text : ""))
			.join("\n");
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
			...(state.config.flat ? { flat: true } : {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
		});
		const finalBlocks = mixed.modified ? mixed.blocks : event.content;
		state.turnAddedTok += estimateMessageTokens(
			{
				role: "toolResult",
				content: finalBlocks as unknown as readonly {
					readonly type: string;
					readonly text?: string;
					readonly thinking?: string;
					readonly [key: string]: unknown;
				}[],
			},
			rhoForEst,
		);
		if (!mixed.modified) return undefined;
		const nextJoinedText = mixed.blocks
			.filter((p) => p.type === "text")
			.map((p) => (typeof p.text === "string" ? p.text : ""))
			.join("\n");
		const nextStructured =
			rawStructured &&
			typeof rawStructured.output === "string" &&
			rawStructured.output === origJoinedText
				? { ...rawStructured, output: nextJoinedText }
				: rawStructured;
		return {
			content: mixed.blocks,
			...(event.details !== undefined ? { details: event.details } : {}),
			...(nextStructured !== undefined
				? { structuredContent: nextStructured }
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
		...(state.config.flat ? { flat: true } : {}),
		extraAnchorPatterns: state.config.extraAnchorPatterns,
	});
	state.turnAddedTok += estimateMessageTokens(
		{ role: "toolResult", content: [{ type: "text", text: admitted.text }] },
		rhoForEst,
	);
	if (!admitted.modified) return undefined;

	const nextStructured =
		rawStructured &&
		typeof rawStructured.output === "string" &&
		rawStructured.output === combined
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
		invalidateProjection(state);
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
	const projGen = projectionGenByState.get(state) ?? 0;
	const projSig = `${projGen}:${ctxEntriesCount}:${promptTok}:${outputTok}:${turnToolChars}`;
	const duplicateProjection = lastProjectionSigByState.get(state) === projSig;
	lastProjectionSigByState.set(state, projSig);

	// Causal pairing: current promptTok reflects turn k-1's post-admission toolResults.
	const deltaTok =
		!duplicateProjection &&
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
		...(state.config.flat ? { flat: true } : {}),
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
	const wrapupTok = plan.wrapupDecision.entries.reduce(
		(s, e) => s + Math.ceil(e.content.length * rhoForEst),
		0,
	);
	state.prevPromptTok = promptTok + outputTok;
	state.lastPromptTok = Math.max(
		0,
		(promptTok > 0 ? promptTok + outputTok : state.lastPromptTok) +
			turnToolTok -
			(plan.compactionPlan.triggered ? plan.compactionPlan.reclaimedTok : 0) +
			wrapupTok,
	);
	state.turnAddedTok = 0;
	state.turnStartUsageTok = state.lastPromptTok;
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
		flat: state.config.flat,
		...(state.config.sessionStartMs !== undefined
			? { sessionStartMs: state.config.sessionStartMs }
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
		sessionStartMs: initialConfig?.sessionStartMs ?? Date.now(),
		sessionId: makeInstanceSessionId(),
		currentModel: initialConfig?.model,
		config: buildConfig(initialConfig?.model, initialConfig),
		telemetryState: undefined,
		nlState: { phase: "ACTIVE", incidentRecoveries: 0 },
		prevPromptTok: 0,
		lastPromptTok: 0,
		turnAddedTok: 0,
		turnStartUsageTok: 0,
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
		state.currentModel = readModelContext(ctx, initialConfig?.model);
		state.config = buildConfig(state.currentModel, initialConfig);
		state.sessionStartMs = state.config.sessionStartMs ?? Date.now();
		state.sessionId = makeInstanceSessionId();
		resolveSessionId(ctx, state);
		state.telemetryState = undefined;
		state.nlState = { phase: "ACTIVE", incidentRecoveries: 0 };
		const usageStart = ctx?.getContextUsage?.()?.tokens;
		const initTok =
			typeof usageStart === "number" &&
			Number.isFinite(usageStart) &&
			usageStart > 0
				? usageStart
				: reconstructBranchTokens(ctx?.sessionManager?.getBranch?.(), 0.42);
		invalidateProjection(state, { nextPromptTok: initTok });
		state.inTurn = false;
		state.pendingInputForNextBoundary = false;
		state.prevContextEntriesCount = 0;
		state.cmdSigByCallId.clear();
		telemetryByModel.clear();
		pendingFollowUpReset = false;
		persistState("session_start");
	});

	const telemetryByModel = new Map<string, TelemetryState | undefined>();
	let pendingFollowUpReset = false;

	pi.on("session_compact", (_event, ctx) => {
		const rho = state.telemetryState?.rhoHat ?? 0.42;
		const usageNow = ctx?.getContextUsage?.()?.tokens;
		const nextTok =
			typeof usageNow === "number" && Number.isFinite(usageNow) && usageNow > 0
				? usageNow
				: reconstructBranchTokens(ctx?.sessionManager?.getBranch?.(), rho);
		invalidateProjection(state, { nextPromptTok: nextTok });
		state.prevContextEntriesCount = 0;
	});

	pi.on("session_tree", (_event, ctx) => {
		const rho = state.telemetryState?.rhoHat ?? 0.42;
		const usageNow = ctx?.getContextUsage?.()?.tokens;
		const nextTok =
			typeof usageNow === "number" && Number.isFinite(usageNow) && usageNow > 0
				? usageNow
				: reconstructBranchTokens(ctx?.sessionManager?.getBranch?.(), rho);
		invalidateProjection(state, { nextPromptTok: nextTok });
		state.prevContextEntriesCount = 0;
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
			flat: initialConfig?.flat ?? state.config.flat,
			...((initialConfig?.sessionStartMs ?? state.config.sessionStartMs) !==
			undefined
				? {
						sessionStartMs:
							initialConfig?.sessionStartMs ?? state.config.sessionStartMs,
					}
				: {}),
			extraAnchorPatterns: state.config.extraAnchorPatterns,
			...(initialConfig?.forcePruneThinking !== undefined
				? { forcePruneThinking: initialConfig.forcePruneThinking }
				: {}),
		});
	};

	pi.on("model_select", (event, ctx) => {
		const ev = event as { model?: ModelMetadataLike };
		const prevKey = `${state.currentModel?.provider ?? ""}:${state.currentModel?.api ?? ""}:${state.currentModel?.id ?? ""}`;
		telemetryByModel.set(prevKey, state.telemetryState);
		const nextModel = ev.model ?? readModelContext(ctx, state.currentModel);
		const nextKey = `${nextModel?.provider ?? ""}:${nextModel?.api ?? ""}:${nextModel?.id ?? ""}`;
		if (nextKey !== prevKey) {
			state.telemetryState = telemetryByModel.get(nextKey);
		}
		invalidateProjection(state, { clearTurnAdded: false });
		refreshLiveFlags(nextModel);
		persistState("model_select");
	});

	// Read-only hook: invalidate causal delta baseline on user interjection and
	// scope NL recovery counts to each distinct user request incident.
	pi.on("input", (event) => {
		const ev = event as { streamingBehavior?: string } | undefined;
		invalidateProjection(state, { clearTurnAdded: false });
		if (ev?.streamingBehavior === "followUp") {
			pendingFollowUpReset = true;
			state.pendingInputForNextBoundary = true;
		} else if (ev?.streamingBehavior === "steer") {
			state.pendingInputForNextBoundary = true;
		} else {
			// Fresh top-level user request begins a new recovery incident while
			// preserving session-level deadline phase.
			state.nlState = { ...state.nlState, incidentRecoveries: 0 };
			if (state.inTurn) {
				state.pendingInputForNextBoundary = true;
			}
		}
		return undefined;
	});

	pi.on("turn_start", (event, ctx) => {
		const ev = event as { turnIndex?: number };
		state.turnIndex = ev.turnIndex ?? state.turnIndex;
		state.inTurn = true;
		state.turnAddedTok = 0;
		if (pendingFollowUpReset) {
			state.nlState = { ...state.nlState, incidentRecoveries: 0 };
			pendingFollowUpReset = false;
		}
		const usageNow = ctx?.getContextUsage?.()?.tokens;
		state.turnStartUsageTok =
			typeof usageNow === "number" && Number.isFinite(usageNow) && usageNow > 0
				? usageNow
				: state.lastPromptTok;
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
