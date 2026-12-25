// L3: Standalone Pi ExtensionAPI plugin for adaptive context-SNR admission,
// hysteresis epoch compaction, and opt-in NL recovery.
// Module deps: mod.config, mod.admission, mod.epoch ONLY (NO mod.telemetry or mod.spill!).

import { createHash, randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
	type AssistMode,
	loadUserPluginConfig,
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
} from "../core/config.ts";
import { admitMixedToolBlocks, admitToolOutput } from "../engines/admission.ts";
import {
	type AssistantMessageLike,
	type BoundaryDraftEntry,
	type CallFact,
	estimateMessageTokens,
	type IncidentStepResult,
	type NlBudgetPhase,
	type NlWrapupState,
	type ProjectedEntryLike,
	planTurnBoundary,
	type ResultFact,
	type StreamObservation,
	type TelemetryState,
	type TurnFacts,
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
	readonly turnIndex?: number;
	readonly messageEntryId?: string;
	readonly toolResultEntryIds?: readonly string[];
	readonly branchId?: string;
	readonly message: {
		readonly role: string;
		readonly stopReason?: string;
		readonly budgetHit?: boolean;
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
		readonly toolCallId?: string;
		readonly toolName?: string;
		readonly isError?: boolean;
		readonly entryId?: string;
		readonly details?: unknown;
		readonly structuredContent?: Record<string, unknown>;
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
	telemetryBaselineValid: boolean;
	inTurn: boolean;
	pendingInputForNextBoundary: boolean;
	prevContextEntriesCount: number;
	readonly cmdSigByCallId: Map<string, string>;
	lastTurnStreamObs?: StreamObservation;
	streamObsAccum?: {
		deltaCount: number;
		totalDeltaBytes: number;
		maxRepetitionWindow: number;
		commentLines: number;
		totalLines: number;
		firstDeltaMs: number;
		lastDeltaMs: number;
		tailWindow: string;
	};
	readonly turnToolExecByCallId: Map<
		string,
		{
			started?: boolean;
			ended?: boolean;
			isError?: boolean;
			hasDetails?: boolean;
			resultDigest?: string;
			inputHash?: string;
		}
	>;
	lastResultDigest: string;
	envEpoch: number;
	verifiedArtifactCount: number;
	lastBranchId: string;
	turnStartMs?: number;
	firstTokenMs?: number;
	awaitingReprefillMeasure?: boolean;
	hardStopBlockedCalls?: number;
	shadowLastDecision?: IncidentStepResult;
	lastIncidentStep?: IncidentStepResult;
}

const MAX_CMD_SIG_ENTRIES = 256;
const MAX_INCIDENT_PERSIST_BYTES = 12_288;
const INCIDENT_PHASE_RESERVE_BYTES = 1_024;
const MAX_PERSISTED_SEEN_IDS = 1;

function buildIncidentPersistSig(
	nlState: NlWrapupState,
	envEpoch: number,
	lastBranchId: string,
): string {
	const inc = nlState.incident;
	const extra = inc?.extraContinueUsed ?? nlState.incidentRecoveries > 0;
	return [
		nlState.phase,
		inc?.truncStreak ?? 0,
		inc?.budgetHitStreak ?? 0,
		inc?.commentSpillStreak ?? 0,
		extra ? 1 : 0,
		inc?.repeatHintEmitted ? 1 : 0,
		inc?.commentSpillHintEmitted ? 1 : 0,
		envEpoch,
		lastBranchId,
	].join("|");
}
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
	pi.registerFlag("ctx-assist-mode", {
		description: "NL recovery & receipt mode: legacy | shadow | assist",
		type: "string",
		default: defaults?.assistMode ?? "legacy",
	});
	pi.registerFlag("ctx-fold-truncated-thinking", {
		description:
			"Fold thinking blocks on skipped truncated turns when compat allows",
		type: "boolean",
		default: defaults?.foldTruncatedThinking === true,
	});
	pi.registerFlag("ctx-stream-observe", {
		description:
			"Observe streaming delta lengths and repetition metrics without persisting text",
		type: "boolean",
		default: defaults?.streamObserve === true,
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

function isEmptyOuterToolOutput(txt: string): boolean {
	const trimmed = txt.trim();
	return (
		trimmed === "" ||
		/^Script completed\r?\nWall time \d+(?:\.\d+)? seconds\r?\nOutput:\s*$/i.test(
			trimmed,
		)
	);
}

function extractCallExitCode(
	call: Record<string, unknown>,
	fallback: number,
): number {
	const direct =
		typeof call.exitCode === "number" && Number.isFinite(call.exitCode)
			? call.exitCode
			: typeof call.exit_code === "number" && Number.isFinite(call.exit_code)
				? call.exit_code
				: undefined;
	return direct !== undefined && direct !== 0 ? direct : fallback;
}

function resolveEffectiveExitCode(
	isError: boolean | undefined,
	rawStructured: Record<string, unknown> | undefined,
	rawDetails: Record<string, unknown> | undefined,
	text: string,
): number {
	if (typeof rawStructured?.exit_code === "number") {
		return rawStructured.exit_code;
	}
	if (typeof rawDetails?.exitCode === "number") {
		return rawDetails.exitCode;
	}
	if (typeof rawDetails?.exit_code === "number") {
		return rawDetails.exit_code;
	}
	if (isError === true) {
		return 1;
	}
	const sample =
		text.length <= 65_536
			? text
			: `${text.slice(0, 8192)}\n${text.slice(-8192)}`;
	const hasInnerTimeout = /"timed_out"\s*:\s*true/.test(sample);
	if (hasInnerTimeout) {
		const innerExitMatch = /"exit_code"\s*:\s*(\d+)/.exec(sample);
		return innerExitMatch ? Number(innerExitMatch[1]) || 124 : 124;
	}
	if (Array.isArray(rawDetails?.calls)) {
		for (const rawCall of rawDetails.calls) {
			if (!rawCall || typeof rawCall !== "object" || Array.isArray(rawCall)) {
				continue;
			}
			const c = rawCall as Record<string, unknown>;
			if (c.status === "timeout" || c.status === "timed_out") {
				return extractCallExitCode(c, 124);
			}
			if (c.status === "error") {
				return extractCallExitCode(c, 1);
			}
		}
	}
	return 0;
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

	const rawStructured = event.structuredContent;
	const rawDetails =
		event.details &&
		typeof event.details === "object" &&
		!Array.isArray(event.details)
			? (event.details as Record<string, unknown>)
			: undefined;

	let errorByteRange:
		| { readonly start: number; readonly end: number }
		| undefined;
	if (state.config.assistMode === "assist") {
		const candidateRange =
			rawDetails?.errorByteRange ?? rawStructured?.errorByteRange;
		if (
			candidateRange &&
			typeof candidateRange === "object" &&
			!Array.isArray(candidateRange)
		) {
			const cr = candidateRange as Record<string, unknown>;
			if (
				typeof cr.start === "number" &&
				typeof cr.end === "number" &&
				Number.isInteger(cr.start) &&
				Number.isInteger(cr.end) &&
				cr.start >= 0 &&
				cr.end >= cr.start
			) {
				errorByteRange = { start: cr.start, end: cr.end };
			}
		}
	}

	const hasText = event.content.some((p) => p.type === "text");
	const hasNonText = hasNonTextParts(event.content);
	const initialJoinedText = hasText
		? event.content
				.filter((p) => p.type === "text")
				.map((p) => (typeof p.text === "string" ? p.text : ""))
				.join("\n")
		: "";

	// Uniquely authorized single read-only subcall passthrough when outer text is empty.
	let passthroughText: string | undefined;
	if (
		state.config.assistMode === "assist" &&
		!hasNonText &&
		isEmptyOuterToolOutput(initialJoinedText) &&
		rawDetails &&
		rawDetails.outputSuppressed !== true
	) {
		const directPass = rawDetails.singleReadOnlyPassthrough;
		if (
			directPass &&
			typeof directPass === "object" &&
			!Array.isArray(directPass)
		) {
			const dp = directPass as Record<string, unknown>;
			if (
				dp.authorized === true &&
				dp.suppressed !== true &&
				dp.callCount === 1 &&
				typeof dp.output === "string" &&
				dp.output.length > 0
			) {
				passthroughText = dp.output;
			}
		} else if (
			Array.isArray(rawDetails.calls) &&
			rawDetails.calls.length === 1 &&
			rawDetails.complete !== false
		) {
			const c0 = rawDetails.calls[0];
			if (c0 && typeof c0 === "object" && !Array.isArray(c0)) {
				const rec = c0 as Record<string, unknown>;
				if (
					rec.readOnly === true &&
					rec.passthroughAllowed === true &&
					rec.suppressed !== true &&
					rec.status === "ok" &&
					typeof rec.output === "string" &&
					rec.output.length > 0
				) {
					passthroughText = rec.output;
				}
			}
		}
	}

	if (!hasText && passthroughText === undefined) {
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

	if (
		!hasNonText &&
		passthroughText === undefined &&
		initialJoinedText.trimStart().startsWith('{"ctx_ptr":true,')
	) {
		const rhoForPtr = state.telemetryState?.rhoHat ?? 0.42;
		state.turnAddedTok += estimateMessageTokens(
			{
				role: "toolResult",
				content: [{ type: "text", text: initialJoinedText }],
			},
			rhoForPtr,
		);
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
			assistMode: state.config.assistMode,
			foldTruncatedThinking: state.config.foldTruncatedThinking,
			streamObserve: state.config.streamObserve,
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

	const combined =
		passthroughText !== undefined ? passthroughText : initialJoinedText;
	const rhoForEst = state.telemetryState?.rhoHat ?? 0.42;
	const sessionId = resolveSessionId(ctx, state);
	const exitCode = resolveEffectiveExitCode(
		event.isError,
		rawStructured,
		rawDetails,
		combined,
	);

	if (hasNonText) {
		const origJoinedText = initialJoinedText;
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
			...(errorByteRange ? { errorByteRange } : {}),
			...(state.config.assistMode === "assist"
				? { autoDetectErrorRange: true }
				: {}),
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
		...(errorByteRange ? { errorByteRange } : {}),
		...(state.config.assistMode === "assist"
			? { autoDetectErrorRange: true }
			: {}),
	});
	state.turnAddedTok += estimateMessageTokens(
		{ role: "toolResult", content: [{ type: "text", text: admitted.text }] },
		rhoForEst,
	);
	if (!admitted.modified && passthroughText === undefined) return undefined;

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

function normalizeToolOutputForDigest(txt: string): string {
	let normalized = txt
		.replace(
			/^Script completed\r?\nWall time \d+(?:\.\d+)? seconds\r?\n/,
			"Script completed\n",
		)
		.replace(
			/^Script failed\r?\nWall time \d+(?:\.\d+)? seconds\r?\n/,
			"Script failed\n",
		);
	if (/"timed_out"\s*:\s*true/.test(normalized)) {
		normalized = normalized
			.replace(/"elapsed_ms":\d+/g, '"elapsed_ms":0')
			.replace(/"ptr":"[^"]*"/g, '"ptr":""')
			.replace(/"restore":"[^"]*"/g, '"restore":""')
			.replace(/"restore_argv":\[[^\]]*\]/g, '"restore_argv":[]');
	}
	return normalized.trim();
}

const COMMENT_LINE_RX = /^\s*(?:#|\/\/|\/\*|\*)/;

function countCodeCommentMetrics(code: string): {
	readonly lines: number;
	readonly commentLines: number;
	readonly commentChars: number;
} {
	let lines = 0;
	let commentLines = 0;
	let commentChars = 0;
	for (const physLine of code.split(/\r?\n/)) {
		if (COMMENT_LINE_RX.test(physLine)) {
			lines += 1;
			commentLines += 1;
			commentChars += physLine.length;
		} else if (physLine.includes("\\n")) {
			const subLines = physLine.split(/\\+n/);
			lines += subLines.length;
			for (const sub of subLines) {
				if (COMMENT_LINE_RX.test(sub)) {
					commentLines += 1;
					commentChars += sub.length;
				}
			}
		} else {
			lines += 1;
		}
	}
	return { lines, commentLines, commentChars };
}

function collectTurnFacts(
	event: PiTurnEndEventLike,
	state: CtxPluginState,
	sessionId: string,
): TurnFacts {
	const stopReason =
		typeof event.message.stopReason === "string"
			? event.message.stopReason
			: "";
	const outcome =
		typeof event.outcome === "string" ? event.outcome : "completed";
	const branchId =
		typeof event.branchId === "string" && event.branchId.trim().length > 0
			? event.branchId.trim()
			: state.lastBranchId || "main";
	const messageEntryId =
		typeof event.messageEntryId === "string" ? event.messageEntryId.trim() : "";

	let trustedSource = true;
	if (
		event.messageEntryId !== undefined &&
		(typeof event.messageEntryId !== "string" || messageEntryId.length === 0)
	) {
		trustedSource = false;
	}
	if (
		Array.isArray(event.toolResultEntryIds) &&
		event.toolResultEntryIds.length !== event.toolResults.length
	) {
		trustedSource = false;
	}

	let trustedBudgetHit = event.message.budgetHit === true;
	const calls: CallFact[] = [];
	let commentLines = 0;
	let codeLines = 0;
	let commentChars = 0;
	let codeChars = 0;

	if (Array.isArray(event.message.content)) {
		for (let i = 0; i < event.message.content.length; i += 1) {
			const block = event.message.content[i];
			if (!block) continue;
			if (
				block.type === "thinking" &&
				typeof block.thinking === "string" &&
				/(?:^|\n)reasoning_budget=0(?:;\s*action=conclude)?\s*$/.test(
					block.thinking,
				)
			) {
				trustedBudgetHit = true;
			}
			if (block.type === "toolCall") {
				const callId = typeof block.id === "string" ? block.id.trim() : "";
				const toolName =
					typeof block.name === "string" ? block.name.trim() : "";
				const args =
					typeof block.arguments === "object" &&
					block.arguments !== null &&
					!Array.isArray(block.arguments)
						? (block.arguments as Record<string, unknown>)
						: null;
				const hasArgs = args !== null && Object.keys(args).length > 0;
				let missingRequiredKey: string | undefined;
				if (!hasArgs) {
					if (toolName === "codemode") missingRequiredKey = "code";
					else if (toolName === "bash") missingRequiredKey = "command";
					else if (
						toolName === "write" ||
						toolName === "edit" ||
						toolName === "read"
					) {
						missingRequiredKey = "path";
					} else if (toolName === "grep" || toolName === "find") {
						missingRequiredKey = "pattern";
					} else if (toolName === "cm_pty") {
						missingRequiredKey = "action";
					}
				}
				const sourceCode =
					toolName === "codemode" && args && typeof args.code === "string"
						? args.code
						: toolName === "bash" && args && typeof args.command === "string"
							? args.command
							: undefined;
				if (sourceCode !== undefined) {
					codeChars += sourceCode.length;
					const m = countCodeCommentMetrics(sourceCode);
					codeLines += m.lines;
					commentLines += m.commentLines;
					commentChars += m.commentChars;
				}
				calls.push({
					callId,
					toolName,
					hasArgs,
					...(missingRequiredKey ? { missingRequiredKey } : {}),
				});
			}
		}
	}

	const results: ResultFact[] = [];
	let parseError: TurnFacts["parseError"];
	let failure: TurnFacts["failure"];
	let hasNewVerifiedArtifact = false;
	let trustedSuccess = false;
	let anyNonErrorExecuted = false;
	let resultChanged = false;
	let hasNewVerifiedObservation = false;
	let sawInnerTimeout = false;
	let timedOutToolName = "";
	let timedOutInputHash = "";
	let sawAllNestedFailed = false;
	let failedNestedToolName = "";
	let failedNestedInputHash = "";
	const digestHasher = createHash("sha256");

	for (let idx = 0; idx < event.toolResults.length; idx += 1) {
		const tr = event.toolResults[idx];
		if (!tr) continue;
		const callId =
			typeof tr.toolCallId === "string" && tr.toolCallId.trim().length > 0
				? tr.toolCallId.trim()
				: calls.length === 1 && event.toolResults.length === 1
					? (calls[0]?.callId ?? "")
					: "";
		const toolName =
			typeof tr.toolName === "string" ? tr.toolName.trim() : undefined;
		const isError = tr.isError === true;

		let txt = "";
		if (typeof tr.content === "string") {
			txt = tr.content;
		} else if (Array.isArray(tr.content)) {
			const parts: string[] = [];
			for (const p of tr.content) {
				if (p && p.type === "text" && typeof p.text === "string") {
					parts.push(p.text);
				}
			}
			txt = parts.join("\n");
		}
		digestHasher.update(normalizeToolOutputForDigest(txt));
		digestHasher.update("\0");

		const detailsRec =
			tr.details && typeof tr.details === "object" && !Array.isArray(tr.details)
				? (tr.details as Record<string, unknown>)
				: undefined;
		const structRec =
			tr.structuredContent &&
			typeof tr.structuredContent === "object" &&
			!Array.isArray(tr.structuredContent)
				? tr.structuredContent
				: undefined;
		const execObs = callId ? state.turnToolExecByCallId.get(callId) : undefined;

		const hasLengthRejectionShape =
			stopReason === "length" &&
			isError &&
			(detailsRec === undefined || Object.keys(detailsRec).length === 0) &&
			structRec === undefined &&
			/^Tool call "[^"]*" was not executed: the response hit the output token limit/i.test(
				txt.trim(),
			);

		let hostRejectedNotRun =
			detailsRec?.notExecuted === true ||
			detailsRec?.rejectedNotRun === true ||
			hasLengthRejectionShape;
		let blockedByGate = false;
		const hostAlreadyReportedNotRun = hasLengthRejectionShape;
		let hostAlreadyGaveNextAction =
			detailsRec?.hostAlreadyGaveNextAction === true ||
			structRec?.hostAlreadyGaveNextAction === true;

		let executed: boolean | undefined;
		if (detailsRec?.executed === true || structRec?.executed === true) {
			executed = true;
		}
		const hasExecutionEvidence =
			typeof structRec?.exit_code === "number" ||
			typeof detailsRec?.exitCode === "number" ||
			typeof detailsRec?.durationMs === "number" ||
			(Array.isArray(detailsRec?.calls) && detailsRec.calls.length > 0);

		if (detailsRec?.blocked === true || structRec?.blocked === true) {
			hostRejectedNotRun = true;
			blockedByGate = true;
			const diagSrc = detailsRec ?? structRec;
			if (typeof diagSrc?.fix === "string" && diagSrc.fix.trim().length > 0) {
				hostAlreadyGaveNextAction = true;
			}
			const code = typeof diagSrc?.code === "string" ? diagSrc.code : "";
			const line =
				typeof diagSrc?.line === "number" && Number.isInteger(diagSrc.line)
					? diagSrc.line
					: undefined;
			const col =
				typeof diagSrc?.col === "number" && Number.isInteger(diagSrc.col)
					? diagSrc.col
					: undefined;
			if (line !== undefined && col !== undefined && !parseError) {
				parseError = {
					line,
					col,
					fixCode:
						typeof diagSrc?.fixCode === "string" ? diagSrc.fixCode : "syntax",
					alreadyReportedByAdapter: diagSrc?.alreadyReported === true,
				};
			}
			if (code) {
				failure = {
					toolName: toolName ?? calls[idx]?.toolName ?? "",
					errorCode: code,
					location:
						line !== undefined && col !== undefined ? `${line}:${col}` : "",
					canonicalInputId:
						execObs?.inputHash ??
						(typeof diagSrc?.inputHash === "string" ? diagSrc.inputHash : ""),
				};
			}
		} else {
			const firstLine = txt.split("\n", 1)[0]?.trim() ?? "";
			if (firstLine.startsWith("{") && firstLine.includes('"blocked":true')) {
				try {
					const parsed = JSON.parse(firstLine) as Record<string, unknown>;
					if (parsed.blocked === true) {
						hostRejectedNotRun = true;
						blockedByGate = true;
						if (
							typeof parsed.fix === "string" &&
							parsed.fix.trim().length > 0
						) {
							hostAlreadyGaveNextAction = true;
						}
						const code = typeof parsed.code === "string" ? parsed.code : "";
						const line =
							typeof parsed.line === "number" && Number.isInteger(parsed.line)
								? parsed.line
								: undefined;
						const col =
							typeof parsed.col === "number" && Number.isInteger(parsed.col)
								? parsed.col
								: undefined;
						if (line !== undefined && col !== undefined && !parseError) {
							parseError = {
								line,
								col,
								fixCode:
									typeof parsed.fixCode === "string"
										? parsed.fixCode
										: "syntax",
								alreadyReportedByAdapter: parsed.alreadyReported === true,
							};
						}
						if (code) {
							failure = {
								toolName: toolName ?? calls[idx]?.toolName ?? "",
								errorCode: code,
								location:
									line !== undefined && col !== undefined
										? `${line}:${col}`
										: "",
								canonicalInputId: execObs?.inputHash ?? "",
							};
						}
					}
				} catch {
					// Ignore non-JSON error lines.
				}
			}
		}

		let nestedCompletedCount: number | undefined;
		let nestedFailedIndex: number | undefined;
		let nestedPartialCause: "timeout" | "error" | undefined;
		let nestedOkCount = 0;
		let nestedErrCount = 0;
		let nestedTimeoutCount = 0;
		if (Array.isArray(detailsRec?.calls)) {
			let okCnt = 0;
			let firstTimeoutIdx: number | undefined;
			let firstErrIdx: number | undefined;
			for (let cIdx = 0; cIdx < detailsRec.calls.length; cIdx += 1) {
				const nc = detailsRec.calls[cIdx];
				if (!nc || typeof nc !== "object" || Array.isArray(nc)) continue;
				const rec = nc as Record<string, unknown>;
				if (rec.status === "ok") {
					okCnt += 1;
				} else if (
					rec.status === "timeout" ||
					rec.status === "timed_out" ||
					rec.status === "unfinished"
				) {
					nestedTimeoutCount += 1;
					if (firstTimeoutIdx === undefined) {
						firstTimeoutIdx = cIdx + 1;
					}
				} else if (rec.status === "error") {
					nestedErrCount += 1;
					if (firstErrIdx === undefined) {
						firstErrIdx = cIdx + 1;
					}
				}
			}
			nestedOkCount = okCnt;
			if (
				typeof detailsRec?.total_calls === "number" &&
				typeof detailsRec?.failed_index === "number"
			) {
				nestedCompletedCount = Math.max(okCnt, detailsRec.failed_index - 1);
				nestedFailedIndex = detailsRec.failed_index;
				nestedPartialCause = "timeout";
			} else if (
				okCnt > 0 &&
				firstTimeoutIdx !== undefined &&
				firstTimeoutIdx > okCnt
			) {
				nestedCompletedCount = okCnt;
				nestedFailedIndex = firstTimeoutIdx;
				nestedPartialCause = "timeout";
			} else if (
				isError &&
				okCnt > 0 &&
				firstErrIdx !== undefined &&
				firstErrIdx > okCnt
			) {
				nestedCompletedCount = okCnt;
				nestedFailedIndex = firstErrIdx;
				nestedPartialCause = /Script timed out|"timed_out"\s*:\s*true/i.test(
					txt,
				)
					? "timeout"
					: "error";
			}
		} else if (
			typeof detailsRec?.total_calls === "number" &&
			typeof detailsRec?.failed_index === "number"
		) {
			nestedCompletedCount = Math.max(0, detailsRec.failed_index - 1);
			nestedFailedIndex = detailsRec.failed_index;
			nestedPartialCause = "timeout";
		}

		const txtSample =
			txt.length <= 65_536 ? txt : `${txt.slice(0, 8192)}\n${txt.slice(-8192)}`;
		const innerTimedOut =
			nestedTimeoutCount > 0 || /"timed_out"\s*:\s*true/.test(txtSample);
		const allNestedFailed =
			Array.isArray(detailsRec?.calls) &&
			detailsRec.calls.length > 0 &&
			nestedOkCount === 0 &&
			(nestedErrCount > 0 || nestedTimeoutCount > 0);
		if (!hostRejectedNotRun && innerTimedOut) {
			sawInnerTimeout = true;
			timedOutToolName ||= toolName ?? calls[idx]?.toolName ?? "codemode";
			timedOutInputHash ||= execObs?.inputHash ?? "";
		} else if (!hostRejectedNotRun && allNestedFailed) {
			sawAllNestedFailed = true;
			failedNestedToolName ||= toolName ?? calls[idx]?.toolName ?? "codemode";
			failedNestedInputHash ||= execObs?.inputHash ?? "";
		}

		const explicitSavedCallIndex =
			typeof detailsRec?.savedCallIndex === "number" &&
			Number.isInteger(detailsRec.savedCallIndex) &&
			detailsRec.savedCallIndex >= 1
				? detailsRec.savedCallIndex
				: undefined;
		const hasSavedResult =
			detailsRec?.verifiedArtifact === true ||
			structRec?.verifiedArtifact === true;

		if (
			detailsRec?.verifiedArtifact === true ||
			structRec?.verifiedArtifact === true
		) {
			hasNewVerifiedArtifact = true;
		}
		if (!isError && !hostRejectedNotRun && !innerTimedOut && !allNestedFailed) {
			anyNonErrorExecuted = true;
		}
		if (
			!failure &&
			isError &&
			!hostRejectedNotRun &&
			typeof detailsRec?.errorCode === "string"
		) {
			failure = {
				toolName: toolName ?? calls[idx]?.toolName ?? "",
				errorCode: detailsRec.errorCode,
				location:
					typeof detailsRec.location === "string" ? detailsRec.location : "",
				canonicalInputId:
					typeof detailsRec.canonicalInputId === "string"
						? detailsRec.canonicalInputId
						: (execObs?.inputHash ?? ""),
			};
		}

		if (
			typeof detailsRec?.nextActionHint === "string" &&
			detailsRec.nextActionHint.length > 0
		) {
			hostAlreadyGaveNextAction = true;
		}

		results.push({
			callId,
			...(toolName ? { toolName } : {}),
			isError,
			...(hostRejectedNotRun ? { hostRejectedNotRun: true } : {}),
			...(blockedByGate ? { blockedByGate: true } : {}),
			...(executed !== undefined ? { executed } : {}),
			...(hasExecutionEvidence ? { hasExecutionEvidence: true } : {}),
			...(nestedCompletedCount !== undefined ? { nestedCompletedCount } : {}),
			...(nestedFailedIndex !== undefined ? { nestedFailedIndex } : {}),
			...(nestedPartialCause ? { partialCause: nestedPartialCause } : {}),
			...(explicitSavedCallIndex !== undefined
				? { savedCallIndex: explicitSavedCallIndex }
				: {}),
			...(hasSavedResult ? { hasSavedResult: true } : {}),
			...(hostAlreadyReportedNotRun ? { hostAlreadyReportedNotRun: true } : {}),
			...(hostAlreadyGaveNextAction ? { hostAlreadyGaveNextAction: true } : {}),
		});
	}

	const curDigest =
		event.toolResults.length > 0 ? digestHasher.digest("hex").slice(0, 16) : "";
	if (curDigest && curDigest !== state.lastResultDigest) {
		resultChanged = true;
	}
	if (curDigest) {
		state.lastResultDigest = curDigest;
	}
	if (!failure && !anyNonErrorExecuted) {
		if (sawInnerTimeout) {
			failure = {
				toolName: timedOutToolName || "codemode",
				errorCode: "inner_timeout",
				location: "timeout",
				canonicalInputId:
					curDigest || timedOutInputHash || timedOutToolName || "codemode",
			};
		} else if (sawAllNestedFailed && failedNestedInputHash) {
			failure = {
				toolName: failedNestedToolName || "codemode",
				errorCode: "nested_error",
				location: "nested",
				canonicalInputId: failedNestedInputHash,
			};
		}
	}
	trustedSuccess = anyNonErrorExecuted;
	hasNewVerifiedObservation = anyNonErrorExecuted && resultChanged;
	const repeatedIdenticalOutput =
		curDigest.length > 0 && !resultChanged && event.toolResults.length > 0;
	const highCommentSpill =
		trustedBudgetHit &&
		commentChars >= 1200 &&
		codeChars > 0 &&
		commentChars / codeChars >= 0.45;

	const commentRatio =
		codeLines > 0 ? Number((commentLines / codeLines).toFixed(3)) : undefined;
	const streamObs: StreamObservation | undefined = state.streamObsAccum
		? {
				deltaCount: state.streamObsAccum.deltaCount,
				totalDeltaBytes: state.streamObsAccum.totalDeltaBytes,
				maxRepetitionWindow: state.streamObsAccum.maxRepetitionWindow,
				...(commentRatio !== undefined ? { commentRatio } : {}),
				elapsedMs: Math.max(
					0,
					state.streamObsAccum.lastDeltaMs - state.streamObsAccum.firstDeltaMs,
				),
			}
		: commentRatio !== undefined
			? {
					deltaCount: 0,
					totalDeltaBytes: 0,
					maxRepetitionWindow: 0,
					commentRatio,
					elapsedMs: 0,
				}
			: undefined;
	if (streamObs) {
		state.lastTurnStreamObs = streamObs;
	}

	return {
		sessionId,
		branchId,
		messageEntryId,
		outcome,
		stopReason,
		trustedSource,
		trustedBudgetHit,
		willContinue: event.toolResults.length > 0,
		externalContinue: event.continue,
		nowMs: Date.now(),
		...(state.config.sessionStartMs !== undefined
			? { sessionStartMs: state.config.sessionStartMs }
			: { sessionStartMs: state.sessionStartMs }),
		...(state.config.hardCaps.sessionDeadlineSec !== undefined
			? { sessionDeadlineSec: state.config.hardCaps.sessionDeadlineSec }
			: {}),
		calls,
		results,
		...(parseError ? { parseError } : {}),
		...(failure ? { failure } : {}),
		...(hasNewVerifiedArtifact ? { hasNewVerifiedArtifact: true } : {}),
		...(trustedSuccess ? { trustedSuccess: true } : {}),
		...(resultChanged ? { resultChanged: true } : {}),
		...(hasNewVerifiedObservation ? { hasNewVerifiedObservation: true } : {}),
		...(repeatedIdenticalOutput ? { repeatedIdenticalOutput: true } : {}),
		...(highCommentSpill ? { highCommentSpill: true } : {}),
		envEpoch: state.envEpoch,
		...(streamObs ? { streamObservation: streamObs } : {}),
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
		state.turnStartMs = undefined;
		state.firstTokenMs = undefined;
		state.awaitingReprefillMeasure = false;
		state.lastIncidentStep = undefined;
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
	const rawCacheHitRatio =
		promptTok > 0 && usage?.cacheRead !== undefined
			? Math.min(1, Math.max(0, usage.cacheRead / promptTok))
			: undefined;
	// Ignore Turn-1 cold starts and post-compaction misses so steady-state KV reuse drives effective kappa.
	const steadyCacheHitRatio =
		rawCacheHitRatio === undefined ||
		state.awaitingReprefillMeasure === true ||
		(state.prevPromptTok === 0 && rawCacheHitRatio === 0)
			? undefined
			: rawCacheHitRatio;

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
	const reprefillTokens =
		usage &&
		(usage.input ?? 0) >= 4_000 &&
		(state.awaitingReprefillMeasure === true ||
			(rawCacheHitRatio !== undefined && rawCacheHitRatio < 0.5))
			? usage.input
			: undefined;
	const reprefillMs =
		reprefillTokens !== undefined &&
		state.turnStartMs !== undefined &&
		state.firstTokenMs !== undefined &&
		state.firstTokenMs > state.turnStartMs
			? state.firstTokenMs - state.turnStartMs
			: undefined;
	state.turnStartMs = undefined;
	state.firstTokenMs = undefined;
	const turnFacts =
		state.config.assistMode !== "legacy"
			? collectTurnFacts(event, state, sessionId)
			: undefined;
	state.turnToolExecByCallId.clear();
	state.streamObsAccum = undefined;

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
		...(reprefillTokens !== undefined && reprefillMs !== undefined
			? { reprefillTokens, reprefillMs }
			: {}),
		...(steadyCacheHitRatio !== undefined
			? { cacheHitRatio: steadyCacheHitRatio }
			: {}),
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
		assistMode: state.config.assistMode,
		foldTruncatedThinking: state.config.foldTruncatedThinking,
		...(turnFacts ? { turnFacts } : {}),
		...(event.messageEntryId ? { messageEntryId: event.messageEntryId } : {}),
	});

	state.telemetryState = plan.telemetryState;
	state.nlState = plan.wrapupDecision.state;
	if (plan.wrapupDecision.shadowStep) {
		state.shadowLastDecision = plan.wrapupDecision.shadowStep;
	}
	if (plan.wrapupDecision.step) {
		state.lastIncidentStep = plan.wrapupDecision.step;
	}
	if (turnFacts?.hasNewVerifiedArtifact) {
		state.verifiedArtifactCount += 1;
	}
	if (turnFacts?.branchId) {
		state.lastBranchId = turnFacts.branchId;
	}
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
	if (plan.foldedFailedTurn) {
		invalidateProjection(state);
	}
	const cleanContinuation =
		!plan.foldedFailedTurn &&
		!hadQueuedInput &&
		!externallyShrank &&
		!hasNonTextInTurn &&
		promptTok > 0 &&
		event.entries.length === 0 &&
		!plan.compactionPlan.triggered &&
		plan.draftEntries.length === 0 &&
		event.toolResults.length > 0;
	state.pendingDeltaChars = cleanContinuation ? turnToolChars : 0;
	state.telemetryBaselineValid = cleanContinuation;
	if (plan.compactionPlan.triggered) {
		state.epoch = plan.compactionPlan.epoch;
	}
	state.awaitingReprefillMeasure = plan.compactionPlan.triggered;
	const nextConfig = resolveRuntimeConfig({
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
		assistMode: state.config.assistMode,
		foldTruncatedThinking: state.config.foldTruncatedThinking,
		streamObserve: state.config.streamObserve,
	});
	state.config = { ...nextConfig, ctx: plan.band.policy };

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
		const rawAssist = pi.getFlag("ctx-assist-mode");
		const assistMode: AssistMode =
			rawAssist === "shadow" || rawAssist === "assist" || rawAssist === "legacy"
				? rawAssist
				: (fallback?.assistMode ?? "legacy");
		const rawFold = pi.getFlag("ctx-fold-truncated-thinking");
		const foldTruncatedThinking =
			typeof rawFold === "boolean"
				? rawFold
				: fallback?.foldTruncatedThinking === true;
		const rawStreamObs = pi.getFlag("ctx-stream-observe");
		const streamObserve =
			typeof rawStreamObs === "boolean"
				? rawStreamObs
				: fallback?.streamObserve === true;
		return resolveRuntimeConfig({
			...fallback,
			pressure: flagPressure,
			forcePruneThinking,
			assistMode,
			foldTruncatedThinking,
			streamObserve,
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
		telemetryBaselineValid: false,
		inTurn: false,
		pendingInputForNextBoundary: false,
		prevContextEntriesCount: 0,
		cmdSigByCallId: new Map(),
		turnToolExecByCallId: new Map(),
		lastResultDigest: "",
		envEpoch: 0,
		verifiedArtifactCount: 0,
		lastBranchId: "main",
		hardStopBlockedCalls: 0,
	};

	let lastPersistedIncidentSig = "";
	let lastPersistedPhase: NlBudgetPhase = "ACTIVE";
	let incidentPersistedBytes = 0;

	const persistState = (reason: string): void => {
		if (reason === "incident_state") {
			const inc = state.nlState.incident;
			const idPrefix = `${state.sessionId}:${state.lastBranchId}:`;
			const compactSeen = (inc?.seenEventIds ?? [])
				.slice(-MAX_PERSISTED_SEEN_IDS)
				.map((id) =>
					id.startsWith(idPrefix) ? id.slice(idPrefix.length) : id,
				);
			const truncStreak = inc?.truncStreak ?? 0;
			const budgetHitStreak = inc?.budgetHitStreak ?? 0;
			const commentSpillStreak = inc?.commentSpillStreak ?? 0;
			const extraContinueUsed =
				inc?.extraContinueUsed ?? state.nlState.incidentRecoveries > 0;
			const repeatHintEmitted = inc?.repeatHintEmitted === true;
			const commentSpillHintEmitted = inc?.commentSpillHintEmitted === true;
			const payload = {
				v: 1,
				...(state.nlState.phase !== "ACTIVE"
					? { phase: state.nlState.phase }
					: {}),
				...(truncStreak > 0 ? { truncStreak } : {}),
				...(budgetHitStreak > 0 ? { budgetHitStreak } : {}),
				...(commentSpillStreak > 0 ? { commentSpillStreak } : {}),
				...(extraContinueUsed ? { extraContinueUsed: true } : {}),
				...(repeatHintEmitted ? { repeatHintEmitted: true } : {}),
				...(commentSpillHintEmitted ? { commentSpillHintEmitted: true } : {}),
				...(state.envEpoch > 0 ? { envEpoch: state.envEpoch } : {}),
				...(state.lastBranchId && state.lastBranchId !== "main"
					? { lastBranchId: state.lastBranchId }
					: {}),
				...(compactSeen.length > 0 ? { seenEventIds: compactSeen } : {}),
			};
			const nextSig = buildIncidentPersistSig(
				state.nlState,
				state.envEpoch,
				state.lastBranchId,
			);
			const bytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
			const isPhaseTransition = state.nlState.phase !== lastPersistedPhase;
			const budgetLimit = isPhaseTransition
				? MAX_INCIDENT_PERSIST_BYTES
				: MAX_INCIDENT_PERSIST_BYTES - INCIDENT_PHASE_RESERVE_BYTES;
			if (incidentPersistedBytes + bytes > budgetLimit) {
				lastPersistedIncidentSig = nextSig;
				return;
			}
			incidentPersistedBytes += bytes;
			lastPersistedIncidentSig = nextSig;
			lastPersistedPhase = state.nlState.phase;
			pi.appendEntry?.("pi-adafastfailcpt:incident-state", payload);
			return;
		}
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
		state.turnToolExecByCallId.clear();
		state.streamObsAccum = undefined;
		state.lastTurnStreamObs = undefined;
		state.lastResultDigest = "";
		state.envEpoch = 0;
		state.verifiedArtifactCount = 0;
		state.lastBranchId = "main";
		state.turnStartMs = undefined;
		state.firstTokenMs = undefined;
		state.awaitingReprefillMeasure = false;
		state.hardStopBlockedCalls = 0;
		state.shadowLastDecision = undefined;
		state.lastIncidentStep = undefined;
		incidentPersistedBytes = 0;

		const branch = ctx?.sessionManager?.getBranch?.();
		if (
			state.config.assistMode !== "legacy" &&
			Array.isArray(branch) &&
			branch.length > 0
		) {
			let restored = false;
			let sawAssistantAfter = false;
			let sawCompactionAfterOrEvicted = false;
			for (let i = branch.length - 1; i >= 0; i -= 1) {
				const raw = branch[i];
				if (typeof raw !== "object" || raw === null) continue;
				const e = raw as {
					readonly type?: unknown;
					readonly customType?: unknown;
					readonly data?: unknown;
					readonly message?: { readonly role?: unknown };
				};
				if (
					e.type === "custom" &&
					e.customType === "pi-adafastfailcpt:incident-state" &&
					e.data &&
					typeof e.data === "object"
				) {
					const d = e.data as Record<string, unknown>;
					if (d.v === 1) {
						const ph =
							d.phase === "SOFT_CONCLUDE" || d.phase === "HARD_STOP"
								? d.phase
								: "ACTIVE";
						const extraUsed = d.extraContinueUsed === true || sawAssistantAfter;
						const restoredBranchId =
							typeof d.lastBranchId === "string" && d.lastBranchId
								? d.lastBranchId
								: "main";
						state.nlState = {
							phase: ph,
							incidentRecoveries: extraUsed ? 1 : 0,
							incident: {
								phase: ph,
								truncStreak:
									typeof d.truncStreak === "number" &&
									Number.isInteger(d.truncStreak)
										? Math.min(3, Math.max(0, d.truncStreak))
										: 0,
								budgetHitStreak:
									typeof d.budgetHitStreak === "number" &&
									Number.isInteger(d.budgetHitStreak)
										? Math.min(3, Math.max(0, d.budgetHitStreak))
										: 0,
								extraContinueUsed: extraUsed,
								repeatHintEmitted: d.repeatHintEmitted === true,
								commentSpillHintEmitted: d.commentSpillHintEmitted === true,
								commentSpillStreak:
									typeof d.commentSpillStreak === "number" &&
									Number.isInteger(d.commentSpillStreak)
										? Math.min(2, Math.max(0, d.commentSpillStreak))
										: 0,
								duplicateFailureCount: 0,
								lastFailure: null,
								envEpoch:
									typeof d.envEpoch === "number" && Number.isInteger(d.envEpoch)
										? d.envEpoch
										: 0,
								seenEventIds: Array.isArray(d.seenEventIds)
									? d.seenEventIds
											.filter(
												(x): x is string =>
													typeof x === "string" && x.length > 0,
											)
											.slice(-32)
											.map((x) =>
												x.includes(":")
													? x
													: `${state.sessionId}:${restoredBranchId}:${x}`,
											)
									: [],
								lastBranchId: restoredBranchId,
							},
						};
						restored = true;
						break;
					}
				}
				if (e.type === "compaction") {
					sawCompactionAfterOrEvicted = true;
				}
				if (e.type === "message" && e.message?.role === "assistant") {
					sawAssistantAfter = true;
				}
			}
			if (!restored && (sawAssistantAfter || sawCompactionAfterOrEvicted)) {
				// Missing/evicted/out-of-order branch state: disable active extra continuation.
				state.nlState = {
					phase: "ACTIVE",
					incidentRecoveries: 1,
					incident: {
						phase: "ACTIVE",
						truncStreak: 0,
						budgetHitStreak: 0,
						extraContinueUsed: true,
						repeatHintEmitted: false,
						commentSpillStreak: 0,
						duplicateFailureCount: 0,
						lastFailure: null,
						envEpoch: 0,
						seenEventIds: [],
						lastBranchId: "main",
					},
				};
			}
		}
		lastPersistedIncidentSig = buildIncidentPersistSig(
			state.nlState,
			state.envEpoch,
			state.lastBranchId,
		);
		lastPersistedPhase = state.nlState.phase;

		const usageStart = ctx?.getContextUsage?.()?.tokens;
		const initTok =
			typeof usageStart === "number" &&
			Number.isFinite(usageStart) &&
			usageStart > 0
				? usageStart
				: reconstructBranchTokens(branch, 0.42);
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
		state.turnStartMs = undefined;
		state.firstTokenMs = undefined;
		state.awaitingReprefillMeasure = false;
		if (state.nlState.incident) {
			state.nlState = {
				...state.nlState,
				incident: {
					...state.nlState.incident,
					lastFailure: null,
					duplicateFailureCount: 0,
					repeatHintEmitted: false,
					commentSpillHintEmitted: false,
					commentSpillStreak: 0,
					budgetHitStreak: 0,
				},
			};
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		const rho = state.telemetryState?.rhoHat ?? 0.42;
		const usageNow = ctx?.getContextUsage?.()?.tokens;
		const branch = ctx?.sessionManager?.getBranch?.();
		const nextTok =
			typeof usageNow === "number" && Number.isFinite(usageNow) && usageNow > 0
				? usageNow
				: reconstructBranchTokens(branch, rho);
		invalidateProjection(state, { nextPromptTok: nextTok });
		state.prevContextEntriesCount = 0;
		state.turnStartMs = undefined;
		state.firstTokenMs = undefined;
		state.awaitingReprefillMeasure = false;
		state.envEpoch += 1;
		if (state.nlState.incident) {
			state.nlState = {
				...state.nlState,
				incident: {
					...state.nlState.incident,
					lastFailure: null,
					duplicateFailureCount: 0,
					repeatHintEmitted: false,
					commentSpillHintEmitted: false,
					commentSpillStreak: 0,
					budgetHitStreak: 0,
					envEpoch: state.envEpoch,
				},
			};
		}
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
			...(initialConfig?.assistMode !== undefined
				? { assistMode: initialConfig.assistMode }
				: { assistMode: state.config.assistMode }),
			...(initialConfig?.foldTruncatedThinking !== undefined
				? {
						foldTruncatedThinking: initialConfig.foldTruncatedThinking,
					}
				: {
						foldTruncatedThinking: state.config.foldTruncatedThinking,
					}),
			...(initialConfig?.streamObserve !== undefined
				? { streamObserve: initialConfig.streamObserve }
				: { streamObserve: state.config.streamObserve }),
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
			state.envEpoch += 1;
			if (state.nlState.incident) {
				state.nlState = {
					...state.nlState,
					incident: {
						...state.nlState.incident,
						lastFailure: null,
						duplicateFailureCount: 0,
						repeatHintEmitted: false,
						commentSpillHintEmitted: false,
						commentSpillStreak: 0,
						budgetHitStreak: 0,
						envEpoch: state.envEpoch,
					},
				};
			}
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
			state.hardStopBlockedCalls = 0;
			state.nlState = {
				phase: state.nlState.phase,
				incidentRecoveries: 0,
				...(state.nlState.incident
					? {
							incident: {
								...state.nlState.incident,
								phase: state.nlState.phase,
								truncStreak: 0,
								budgetHitStreak: 0,
								extraContinueUsed: false,
								repeatHintEmitted: false,
								commentSpillHintEmitted: false,
								commentSpillStreak: 0,
								duplicateFailureCount: 0,
								lastFailure: null,
							},
						}
					: {}),
			};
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
		state.turnStartMs = Date.now();
		state.firstTokenMs = undefined;
		state.turnAddedTok = 0;
		state.turnToolExecByCallId.clear();
		state.streamObsAccum = undefined;
		if (pendingFollowUpReset) {
			state.nlState = {
				phase: state.nlState.phase,
				incidentRecoveries: 0,
				...(state.nlState.incident
					? {
							incident: {
								...state.nlState.incident,
								phase: state.nlState.phase,
								truncStreak: 0,
								budgetHitStreak: 0,
								extraContinueUsed: false,
								repeatHintEmitted: false,
								commentSpillHintEmitted: false,
								commentSpillStreak: 0,
								duplicateFailureCount: 0,
								lastFailure: null,
							},
						}
					: {}),
			};
			pendingFollowUpReset = false;
		}
		const usageNow = ctx?.getContextUsage?.()?.tokens;
		state.turnStartUsageTok =
			typeof usageNow === "number" && Number.isFinite(usageNow) && usageNow > 0
				? usageNow
				: state.lastPromptTok;
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
	});

	pi.on("message_update", (event) => {
		const ev = event as {
			readonly assistantMessageEvent?: {
				readonly type?: string;
				readonly delta?: string;
			};
		};
		const ae = ev?.assistantMessageEvent;
		if (
			state.turnStartMs !== undefined &&
			state.firstTokenMs === undefined &&
			(ae?.type === "thinking_start" ||
				ae?.type === "thinking_delta" ||
				ae?.type === "text_start" ||
				ae?.type === "text_delta" ||
				ae?.type === "toolcall_start" ||
				ae?.type === "toolcall_delta")
		) {
			state.firstTokenMs = Date.now();
		}
		if (!state.config.streamObserve) return undefined;
		const delta = typeof ae?.delta === "string" ? ae.delta : "";
		if (!delta) return undefined;
		const now = Date.now();
		if (!state.streamObsAccum) {
			state.streamObsAccum = {
				deltaCount: 0,
				totalDeltaBytes: 0,
				maxRepetitionWindow: 0,
				commentLines: 0,
				totalLines: 0,
				firstDeltaMs: now,
				lastDeltaMs: now,
				tailWindow: "",
			};
		}
		const acc = state.streamObsAccum;
		acc.deltaCount += 1;
		acc.totalDeltaBytes += Buffer.byteLength(delta, "utf8");
		acc.lastDeltaMs = now;
		if (ae?.type === "toolcall_delta") {
			const lines = delta.split(/\r?\n|\\+n/);
			acc.totalLines += lines.length;
			for (const l of lines) {
				if (/^\s*(?:#|\/\/)/.test(l)) acc.commentLines += 1;
			}
		}
		const combined = (acc.tailWindow + delta).slice(-256);
		acc.tailWindow = combined;
		if (combined.length >= 48) {
			const unit = combined.slice(-16);
			const prevIdx = combined.lastIndexOf(unit, combined.length - 17);
			if (prevIdx >= 0) {
				const period = combined.length - 16 - prevIdx;
				if (period > 0 && period <= 128) {
					acc.maxRepetitionWindow = Math.max(acc.maxRepetitionWindow, period);
				}
			}
		}
		return undefined;
	});

	pi.on("tool_call", (event) => {
		const ev = event as {
			toolCallId?: string;
			parentToolCallId?: string;
			input?: Record<string, unknown>;
		};
		if (ev.parentToolCallId !== undefined) return undefined;

		const deadlineSec = state.config.hardCaps.sessionDeadlineSec;
		if (
			deadlineSec !== undefined &&
			Number.isFinite(deadlineSec) &&
			deadlineSec > 0 &&
			state.nlState.phase !== "ACTIVE"
		) {
			const startMs = state.config.sessionStartMs ?? state.sessionStartMs;
			const remainingSec = deadlineSec - (Date.now() - startMs) / 1000;
			if (remainingSec <= 0) {
				const blockedCount = (state.hardStopBlockedCalls ?? 0) + 1;
				state.hardStopBlockedCalls = blockedCount;
				if (blockedCount >= 2 || remainingSec <= -15) {
					return {
						block: true,
						reason: "Session deadline exceeded. Stopping.",
						terminate: true,
					};
				}
				return {
					block: true,
					reason:
						"Session deadline reached. Tool execution disabled. Output your final answer now.",
				};
			}
		}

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
		if (state.turnToolExecByCallId.size < 64) {
			const inputHash = createHash("sha256")
				.update(JSON.stringify(input))
				.digest("hex")
				.slice(0, 16);
			const cur = state.turnToolExecByCallId.get(ev.toolCallId) ?? {};
			state.turnToolExecByCallId.set(ev.toolCallId, { ...cur, inputHash });
		}
		return undefined;
	});

	pi.on("tool_execution_start", (event) => {
		const ev = event as { readonly toolCallId?: string };
		if (
			typeof ev?.toolCallId === "string" &&
			ev.toolCallId &&
			state.turnToolExecByCallId.size < 64
		) {
			const cur = state.turnToolExecByCallId.get(ev.toolCallId) ?? {};
			state.turnToolExecByCallId.set(ev.toolCallId, { ...cur, started: true });
		}
		return undefined;
	});

	pi.on("tool_execution_end", (event) => {
		const ev = event as {
			readonly toolCallId?: string;
			readonly isError?: boolean;
		};
		if (
			typeof ev?.toolCallId === "string" &&
			ev.toolCallId &&
			state.turnToolExecByCallId.size < 64
		) {
			const cur = state.turnToolExecByCallId.get(ev.toolCallId) ?? {};
			state.turnToolExecByCallId.set(ev.toolCallId, {
				...cur,
				ended: true,
				...(typeof ev.isError === "boolean" ? { isError: ev.isError } : {}),
			});
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
		return handleToolResult(event as PiToolResultEventLike, ctx, state);
	});

	pi.on("turn_end", (event, ctx) => {
		refreshLiveFlags(readModelContext(ctx, state.currentModel));
		const evOutcome = (event as PiTurnEndEventLike)?.outcome;
		const out = handleTurnEnd(event as PiTurnEndEventLike, ctx, state);
		if (
			evOutcome !== "aborted" &&
			evOutcome !== "error" &&
			state.config.assistMode !== "legacy" &&
			state.lastIncidentStep &&
			!state.lastIncidentStep.deduplicated
		) {
			const step = state.lastIncidentStep;
			const curSig = buildIncidentPersistSig(
				state.nlState,
				state.envEpoch,
				state.lastBranchId,
			);
			const stepEmitted =
				step.triggered !== "none" ||
				step.hint.text.length > 0 ||
				step.action.kind !== "none" ||
				step.continueExtra ||
				step.deadlineContinue;
			if (curSig !== lastPersistedIncidentSig || stepEmitted) {
				persistState("incident_state");
			}
		}
		return out;
	});

	return state;
}

export default function defaultCtxSnrPlugin(pi: PiExtensionApiLike): void {
	ctxSnrPlugin(pi, loadUserPluginConfig());
}
