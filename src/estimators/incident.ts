// L1: Deterministic receipt classification, bounded incident progression,
// and single-line action selection. Module deps: wire ONLY.

import {
	type FormattedHint,
	formatHint,
	type HintCode,
	type PartialCause,
	type RepeatKind,
} from "../core/hint.ts";

export const MAX_BATCH_CALLS = 32;
export const MAX_SEEN_EVENT_IDS = 32;

export type IncidentPhase = "ACTIVE" | "SOFT_CONCLUDE" | "HARD_STOP";

export type ItemExecStatus = "executed" | "skipped" | "unknown";

export type BatchReceiptStatus =
	"text_only" | "executed" | "skipped" | "partial" | "unknown";

export interface CallFact {
	readonly callId: string;
	readonly toolName: string;
	readonly hasArgs: boolean;
	readonly missingRequiredKey?: string;
}

export interface ResultFact {
	readonly callId: string;
	readonly toolName?: string;
	readonly isError: boolean;
	readonly hostRejectedNotRun?: boolean;
	readonly blockedByGate?: boolean;
	readonly executed?: boolean;
	readonly hasExecutionEvidence?: boolean;
	readonly hasSideEffects?: boolean;
	readonly nestedCompletedCount?: number;
	readonly nestedFailedIndex?: number;
	readonly partialCause?: PartialCause;
	readonly savedCallIndex?: number;
	readonly hasSavedResult?: boolean;
	readonly hostAlreadyGaveNextAction?: boolean;
	readonly hostAlreadyReportedNotRun?: boolean;
}

export interface PairedCallResult {
	readonly call: CallFact;
	readonly result: ResultFact | null;
	readonly stopReason: string;
	readonly trustedSource: boolean;
}

export interface BatchMatchResult {
	readonly valid: boolean;
	readonly overflow: boolean;
	readonly textOnly: boolean;
	readonly pairs: readonly PairedCallResult[];
	readonly orphanResults: number;
	readonly invalidReason?: string;
}

export interface BatchReceipt {
	readonly status: BatchReceiptStatus;
	readonly itemStatuses: readonly ItemExecStatus[];
	readonly primaryTool: string;
	readonly partialCause: PartialCause | undefined;
	readonly finishedCount: number | undefined;
	readonly failedIndex: number | undefined;
	readonly savedCallIndex: number | undefined;
	readonly missingRequiredKey: string | undefined;
	readonly hostAlreadyReportedNotRun: boolean;
	readonly hostAlreadyGaveNextAction: boolean;
	readonly reason: string;
}

export interface FailureFingerprint {
	readonly toolName: string;
	readonly errorCode: string;
	readonly location: string;
	readonly canonicalInputId: string;
}

export interface ParseErrorFact {
	readonly line: number;
	readonly col: number;
	readonly fixCode?: string;
	readonly alreadyReportedByAdapter?: boolean;
}

export interface StreamObservation {
	readonly deltaCount: number;
	readonly totalDeltaBytes: number;
	readonly maxRepetitionWindow: number;
	readonly commentRatio?: number;
	readonly elapsedMs: number;
}

export interface TurnFacts {
	readonly sessionId: string;
	readonly branchId: string;
	readonly messageEntryId: string;
	readonly outcome: string;
	readonly stopReason: string;
	readonly trustedSource: boolean;
	readonly trustedBudgetHit: boolean;
	readonly willContinue: boolean;
	readonly externalContinue: boolean;
	readonly nowMs: number;
	readonly sessionStartMs?: number;
	readonly sessionDeadlineSec?: number;
	readonly calls: readonly CallFact[];
	readonly results: readonly ResultFact[];
	readonly parseError?: ParseErrorFact;
	readonly failure?: Partial<FailureFingerprint>;
	readonly hasNewVerifiedArtifact?: boolean;
	readonly trustedSuccess?: boolean;
	readonly resultChanged?: boolean;
	readonly hasNewVerifiedObservation?: boolean;
	readonly repeatedIdenticalOutput?: boolean;
	readonly highCommentSpill?: boolean;
	readonly envEpoch?: number;
	readonly freeBytes?: number;
	readonly separator?: string;
	readonly streamObservation?: StreamObservation;
}

export interface IncidentState {
	readonly phase: IncidentPhase;
	readonly truncStreak: number;
	readonly budgetHitStreak: number;
	readonly extraContinueUsed: boolean;
	readonly repeatHintEmitted: boolean;
	readonly commentSpillHintEmitted?: boolean;
	readonly commentSpillStreak?: number;
	readonly duplicateFailureCount: number;
	readonly lastFailure: FailureFingerprint | null;
	readonly envEpoch: number;
	readonly seenEventIds: readonly string[];
	readonly lastBranchId: string;
}

export interface ProgressUpdate {
	readonly budgetHitStreak: number;
	readonly isDuplicateFailure: boolean;
	readonly duplicateFailureCount: number;
	readonly lastFailure: FailureFingerprint | null;
	readonly repeatHintEmitted: boolean;
	readonly commentSpillHintEmitted?: boolean;
	readonly commentSpillStreak: number;
	readonly repeatKind?: RepeatKind;
	readonly hasNewFact: boolean;
	readonly envEpoch: number;
}

export interface ActionChoice {
	readonly kind: HintCode;
	readonly tool: string;
	readonly partialCause: PartialCause | undefined;
	readonly repeatKind: RepeatKind | undefined;
	readonly nextPhase: IncidentPhase;
	readonly nextTruncStreak: number;
	readonly needsRecovery: boolean;
	readonly allowExtraContinue: boolean;
	readonly deadlineContinue: boolean;
	readonly remainingSec: number | undefined;
	readonly savedCallIndex: number | undefined;
	readonly finishedCount: number | undefined;
	readonly failedIndex: number | undefined;
	readonly line: number | undefined;
	readonly col: number | undefined;
	readonly fixCode: string | undefined;
	readonly missingKey: string | undefined;
	readonly hostAlreadyReportedNotRun: boolean;
	readonly hostAlreadyGaveNextAction: boolean;
	readonly nextRepeatHintEmitted: boolean;
	readonly nextCommentSpillHintEmitted?: boolean;
	readonly nextCommentSpillStreak: number;
}

export interface IncidentStepInput {
	readonly state: IncidentState;
	readonly facts: TurnFacts;
}

export interface IncidentStepResult {
	readonly state: IncidentState;
	readonly receipt: BatchReceipt;
	readonly progress: ProgressUpdate;
	readonly action: ActionChoice;
	readonly hint: FormattedHint;
	readonly continueExtra: boolean;
	readonly deadlineContinue: boolean;
	readonly triggered: "none" | "budget" | "deadline";
	readonly deduplicated: boolean;
}

export function matchBatch(
	calls: readonly CallFact[],
	results: readonly ResultFact[],
	meta?: { readonly stopReason?: string; readonly trustedSource?: boolean },
): BatchMatchResult {
	const stopReason = meta?.stopReason ?? "";
	const trustedSource = meta?.trustedSource !== false;

	if (calls.length === 0 && results.length === 0) {
		return {
			valid: true,
			overflow: false,
			textOnly: true,
			pairs: [],
			orphanResults: 0,
		};
	}

	if (calls.length > MAX_BATCH_CALLS || results.length > MAX_BATCH_CALLS) {
		return {
			valid: false,
			overflow: true,
			textOnly: false,
			pairs: [],
			orphanResults: 0,
			invalidReason: "batch_overflow",
		};
	}

	if (calls.length === 0 && results.length > 0) {
		return {
			valid: false,
			overflow: false,
			textOnly: false,
			pairs: [],
			orphanResults: results.length,
			invalidReason: "orphan_results",
		};
	}

	const resultById = new Map<string, { res: ResultFact; consumed: boolean }>();
	for (const res of results) {
		const id = typeof res.callId === "string" ? res.callId.trim() : "";
		if (!id) {
			return {
				valid: false,
				overflow: false,
				textOnly: false,
				pairs: [],
				orphanResults: 0,
				invalidReason: "missing_result_id",
			};
		}
		if (resultById.has(id)) {
			return {
				valid: false,
				overflow: false,
				textOnly: false,
				pairs: [],
				orphanResults: 0,
				invalidReason: "duplicate_result_id",
			};
		}
		resultById.set(id, { res, consumed: false });
	}

	const seenCallIds = new Set<string>();
	const pairs: PairedCallResult[] = [];
	let valid = trustedSource;
	let invalidReason: string | undefined = trustedSource
		? undefined
		: "untrusted_source";

	for (const call of calls) {
		const id = typeof call.callId === "string" ? call.callId.trim() : "";
		if (!id || seenCallIds.has(id)) {
			valid = false;
			invalidReason ??= !id ? "missing_call_id" : "duplicate_call_id";
			pairs.push({
				call,
				result: null,
				stopReason,
				trustedSource: false,
			});
			continue;
		}
		seenCallIds.add(id);
		const slot = resultById.get(id);
		if (!slot) {
			valid = false;
			invalidReason ??= "missing_result_for_call";
			pairs.push({
				call,
				result: null,
				stopReason,
				trustedSource: false,
			});
			continue;
		}
		if (slot.consumed) {
			valid = false;
			invalidReason ??= "reused_result";
			pairs.push({
				call,
				result: null,
				stopReason,
				trustedSource: false,
			});
			continue;
		}
		if (
			slot.res.toolName &&
			call.toolName &&
			slot.res.toolName !== call.toolName
		) {
			valid = false;
			invalidReason ??= "tool_name_mismatch";
			pairs.push({
				call,
				result: null,
				stopReason,
				trustedSource: false,
			});
			continue;
		}
		slot.consumed = true;
		pairs.push({
			call,
			result: slot.res,
			stopReason,
			trustedSource,
		});
	}

	let orphanResults = 0;
	for (const slot of resultById.values()) {
		if (!slot.consumed) orphanResults += 1;
	}
	if (orphanResults > 0) {
		valid = false;
		invalidReason ??= "unconsumed_results";
	}

	return {
		valid,
		overflow: false,
		textOnly: false,
		pairs,
		orphanResults,
		...(invalidReason ? { invalidReason } : {}),
	};
}

export function classifyResult(pair: PairedCallResult): ItemExecStatus {
	if (!pair.trustedSource || !pair.result) {
		return "unknown";
	}
	const r = pair.result;
	const nestedCompleted = r.nestedCompletedCount ?? 0;
	const hasExecConflict =
		r.executed === true ||
		r.hasExecutionEvidence === true ||
		r.hasSideEffects === true ||
		nestedCompleted > 0 ||
		!r.isError;

	if (r.hostRejectedNotRun === true) {
		if (hasExecConflict) {
			return "unknown";
		}
		return "skipped";
	}

	if (
		r.executed === true ||
		r.hasExecutionEvidence === true ||
		nestedCompleted > 0
	) {
		return "executed";
	}

	if (pair.stopReason !== "length") {
		return "executed";
	}

	return "unknown";
}

export function resolveReceipt(input: {
	readonly calls: readonly CallFact[];
	readonly results: readonly ResultFact[];
	readonly stopReason: string;
	readonly trustedSource: boolean;
}): BatchReceipt {
	const matched = matchBatch(input.calls, input.results, {
		stopReason: input.stopReason,
		trustedSource: input.trustedSource,
	});
	const primaryTool = input.calls[0]?.toolName ?? "";

	if (matched.textOnly) {
		return {
			status: "text_only",
			itemStatuses: [],
			primaryTool: "",
			partialCause: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			savedCallIndex: undefined,
			missingRequiredKey: undefined,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: false,
			reason: "no_tool_calls",
		};
	}

	if (!matched.valid || matched.pairs.length === 0) {
		return {
			status: "unknown",
			itemStatuses: matched.pairs.map(() => "unknown" as const),
			primaryTool,
			partialCause: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			savedCallIndex: undefined,
			missingRequiredKey: undefined,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: false,
			reason: matched.invalidReason ?? "invalid_batch",
		};
	}

	const itemStatuses: ItemExecStatus[] = [];
	let skippedCount = 0;
	let executedCount = 0;
	let unknownCount = 0;
	let firstMissingKey: string | undefined;
	let savedCallIndex: number | undefined;
	let finishedCount: number | undefined;
	let failedIndex: number | undefined;
	let partialCause: PartialCause | undefined;
	let hostReportedNotRun = true;
	let hostGaveNext = false;

	for (let i = 0; i < matched.pairs.length; i += 1) {
		const pair = matched.pairs[i];
		if (!pair) continue;
		const st = classifyResult(pair);
		itemStatuses.push(st);
		if (st === "skipped") skippedCount += 1;
		else if (st === "executed") executedCount += 1;
		else unknownCount += 1;

		if (
			firstMissingKey === undefined &&
			pair.call.missingRequiredKey &&
			pair.call.missingRequiredKey.length > 0
		) {
			firstMissingKey = pair.call.missingRequiredKey;
		}
		if (pair.result) {
			if (pair.result.hostAlreadyReportedNotRun !== true) {
				hostReportedNotRun = false;
			}
			if (pair.result.hostAlreadyGaveNextAction === true) {
				hostGaveNext = true;
			}
			if (
				st === "executed" &&
				!pair.result.isError &&
				savedCallIndex === undefined &&
				(pair.result.savedCallIndex !== undefined ||
					pair.result.hasSavedResult === true)
			) {
				savedCallIndex = pair.result.savedCallIndex ?? i + 1;
			}
			if (
				pair.result.nestedCompletedCount !== undefined &&
				pair.result.nestedCompletedCount > 0 &&
				pair.result.nestedFailedIndex !== undefined &&
				pair.result.nestedFailedIndex > pair.result.nestedCompletedCount
			) {
				finishedCount = pair.result.nestedCompletedCount;
				failedIndex = pair.result.nestedFailedIndex;
				partialCause = pair.result.partialCause ?? "timeout";
			}
		} else {
			hostReportedNotRun = false;
		}
	}

	if (unknownCount > 0) {
		return {
			status: "unknown",
			itemStatuses,
			primaryTool,
			partialCause: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			savedCallIndex,
			missingRequiredKey: firstMissingKey,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: hostGaveNext,
			reason: "ambiguous_item",
		};
	}

	if (skippedCount === itemStatuses.length && skippedCount > 0) {
		return {
			status: "skipped",
			itemStatuses,
			primaryTool,
			partialCause: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			savedCallIndex: undefined,
			missingRequiredKey: firstMissingKey,
			hostAlreadyReportedNotRun: hostReportedNotRun,
			hostAlreadyGaveNextAction: hostGaveNext,
			reason: "all_skipped",
		};
	}

	if (
		(executedCount > 0 && skippedCount > 0) ||
		(finishedCount !== undefined && failedIndex !== undefined)
	) {
		let derivedFinished = finishedCount;
		let derivedFailed = failedIndex;
		const firstNonExec = itemStatuses.findIndex((s) => s !== "executed");
		if (derivedFinished === undefined && executedCount > 0) {
			derivedFinished = executedCount;
			if (firstNonExec >= 0) derivedFailed = firstNonExec + 1;
		}
		if (partialCause === undefined && executedCount > 0 && skippedCount > 0) {
			const firstSkippedPair =
				firstNonExec >= 0 ? matched.pairs[firstNonExec] : undefined;
			partialCause =
				input.stopReason === "length"
					? "truncated"
					: firstSkippedPair?.result?.blockedByGate === true
						? "blocked"
						: "truncated";
		}
		return {
			status: "partial",
			itemStatuses,
			primaryTool,
			partialCause,
			finishedCount: derivedFinished,
			failedIndex: derivedFailed,
			savedCallIndex,
			missingRequiredKey: firstMissingKey,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: hostGaveNext,
			reason: "partial_execution",
		};
	}

	return {
		status: "executed",
		itemStatuses,
		primaryTool,
		partialCause: undefined,
		finishedCount: undefined,
		failedIndex: undefined,
		savedCallIndex,
		missingRequiredKey: firstMissingKey,
		hostAlreadyReportedNotRun: false,
		hostAlreadyGaveNextAction: hostGaveNext,
		reason: "all_executed",
	};
}

export function updateProgress(
	prev: IncidentState,
	facts: TurnFacts,
): ProgressUpdate {
	const budgetHitStreak = facts.trustedBudgetHit
		? Math.min(prev.budgetHitStreak + 1, 3)
		: 0;
	const commentSpillStreak =
		facts.trustedBudgetHit && facts.highCommentSpill === true
			? Math.min((prev.commentSpillStreak ?? 0) + 1, 2)
			: 0;
	const nextEnvEpoch =
		facts.envEpoch !== undefined ? facts.envEpoch : prev.envEpoch;
	const envChanged =
		facts.envEpoch !== undefined && facts.envEpoch !== prev.envEpoch;

	const prevCommentEmitted = prev.commentSpillHintEmitted === true;
	const clearedBySuccess =
		facts.trustedSuccess === true && facts.resultChanged === true;
	const clearedByArtifact = facts.hasNewVerifiedArtifact === true;
	const cleared = envChanged || clearedBySuccess || clearedByArtifact;
	const hasNewFact = cleared || facts.hasNewVerifiedObservation === true;
	// Do not reset comment-spill suppression on turns that are still spilling comments;
	// only genuine clean or non-budget-hit turns clear comment-spill suppression.
	const nextCommentEmitted =
		facts.highCommentSpill === true
			? prevCommentEmitted
			: cleared || !facts.trustedBudgetHit
				? false
				: prevCommentEmitted;

	if (cleared) {
		return {
			budgetHitStreak,
			isDuplicateFailure: false,
			duplicateFailureCount: 0,
			lastFailure: null,
			repeatHintEmitted: false,
			commentSpillHintEmitted: nextCommentEmitted,
			commentSpillStreak,
			hasNewFact: true,
			envEpoch: nextEnvEpoch,
		};
	}

	const f = facts.failure;
	const toolName = typeof f?.toolName === "string" ? f.toolName.trim() : "";
	const errorCode = typeof f?.errorCode === "string" ? f.errorCode.trim() : "";
	const location = typeof f?.location === "string" ? f.location.trim() : "";
	const canonicalInputId =
		typeof f?.canonicalInputId === "string" ? f.canonicalInputId.trim() : "";

	if (toolName && errorCode && location && canonicalInputId) {
		const cur: FailureFingerprint = {
			toolName,
			errorCode,
			location,
			canonicalInputId,
		};
		const prevF = prev.lastFailure;
		const same =
			prevF !== null &&
			prevF.toolName === cur.toolName &&
			prevF.errorCode === cur.errorCode &&
			prevF.location === cur.location &&
			prevF.canonicalInputId === cur.canonicalInputId;
		return {
			budgetHitStreak,
			isDuplicateFailure: same,
			duplicateFailureCount: same ? prev.duplicateFailureCount + 1 : 1,
			lastFailure: cur,
			repeatHintEmitted: same ? prev.repeatHintEmitted : false,
			commentSpillHintEmitted: nextCommentEmitted,
			commentSpillStreak,
			...(same ? { repeatKind: "error" as const } : {}),
			hasNewFact,
			envEpoch: nextEnvEpoch,
		};
	}

	if (f) {
		// Incomplete failure fingerprint cannot prove equivalence -> break repeat chain.
		return {
			budgetHitStreak,
			isDuplicateFailure: false,
			duplicateFailureCount: 0,
			lastFailure: null,
			repeatHintEmitted: false,
			commentSpillHintEmitted: nextCommentEmitted,
			commentSpillStreak,
			hasNewFact,
			envEpoch: nextEnvEpoch,
		};
	}

	if (facts.repeatedIdenticalOutput === true && !hasNewFact) {
		return {
			budgetHitStreak,
			isDuplicateFailure: true,
			duplicateFailureCount: Math.max(2, prev.duplicateFailureCount + 1),
			lastFailure: null,
			repeatHintEmitted: prev.repeatHintEmitted,
			commentSpillHintEmitted: nextCommentEmitted,
			commentSpillStreak,
			repeatKind: "unchanged",
			hasNewFact,
			envEpoch: nextEnvEpoch,
		};
	}

	return {
		budgetHitStreak,
		isDuplicateFailure: false,
		duplicateFailureCount: prev.duplicateFailureCount,
		lastFailure: prev.lastFailure,
		repeatHintEmitted: prev.repeatHintEmitted,
		commentSpillHintEmitted: nextCommentEmitted,
		commentSpillStreak,
		hasNewFact,
		envEpoch: nextEnvEpoch,
	};
}

export function chooseAction(input: {
	readonly state: IncidentState;
	readonly facts: TurnFacts;
	readonly receipt: BatchReceipt;
	readonly progress: ProgressUpdate;
}): ActionChoice {
	const { state, facts, receipt, progress } = input;
	const base = {
		tool: receipt.primaryTool,
		partialCause: undefined as PartialCause | undefined,
		repeatKind: undefined as RepeatKind | undefined,
		nextPhase: state.phase,
		nextTruncStreak: state.truncStreak,
		needsRecovery: false,
		allowExtraContinue: false,
		deadlineContinue: false,
		remainingSec: undefined as number | undefined,
		savedCallIndex: receipt.savedCallIndex,
		finishedCount: receipt.finishedCount,
		failedIndex: receipt.failedIndex,
		line: undefined as number | undefined,
		col: undefined as number | undefined,
		fixCode: undefined as string | undefined,
		missingKey: undefined as string | undefined,
		hostAlreadyReportedNotRun: receipt.hostAlreadyReportedNotRun,
		hostAlreadyGaveNextAction: receipt.hostAlreadyGaveNextAction,
		nextRepeatHintEmitted: progress.repeatHintEmitted,
		nextCommentSpillHintEmitted: progress.commentSpillHintEmitted === true,
		nextCommentSpillStreak: progress.commentSpillStreak,
	};

	if (state.phase === "SOFT_CONCLUDE") {
		return {
			...base,
			kind: "none",
			nextPhase: "HARD_STOP",
		};
	}
	if (
		state.phase === "HARD_STOP" ||
		facts.outcome === "aborted" ||
		facts.outcome === "error"
	) {
		return {
			...base,
			kind: "none",
		};
	}

	// 1. Explicit deadline window takes highest priority over retries/diagnostics.
	if (
		facts.sessionDeadlineSec !== undefined &&
		Number.isFinite(facts.sessionDeadlineSec) &&
		facts.sessionDeadlineSec > 0 &&
		facts.sessionStartMs !== undefined &&
		Number.isFinite(facts.sessionStartMs)
	) {
		const offsetSec = Math.min(90, facts.sessionDeadlineSec * 0.2);
		const windowStartMs =
			facts.sessionStartMs +
			Math.max(0, (facts.sessionDeadlineSec - offsetSec) * 1000);
		if (facts.nowMs >= windowStartMs) {
			const remainingSec = Math.max(
				0,
				Math.floor(
					(facts.sessionStartMs +
						facts.sessionDeadlineSec * 1000 -
						facts.nowMs) /
						1000,
				),
			);
			return {
				...base,
				kind: "deadline",
				nextPhase: "SOFT_CONCLUDE",
				deadlineContinue: true,
				remainingSec,
				hostAlreadyGaveNextAction: false,
			};
		}
	}

	// 2. Partial execution or unknown execution status blocks blind retry.
	if (receipt.status === "partial") {
		if (
			receipt.partialCause === "blocked" &&
			receipt.hostAlreadyGaveNextAction
		) {
			return {
				...base,
				kind: "exec_partial",
				partialCause: "blocked",
				needsRecovery: false,
				allowExtraContinue: false,
			};
		}
		return {
			...base,
			kind: "exec_partial",
			partialCause: receipt.partialCause,
			needsRecovery: true,
			allowExtraContinue: true,
		};
	}
	if (receipt.status === "unknown") {
		return {
			...base,
			kind: "exec_unknown",
			needsRecovery: true,
			allowExtraContinue: false,
		};
	}

	// 3. Length truncation routing (strictly separated from extra continuation).
	if (facts.stopReason === "length") {
		if (receipt.status === "skipped") {
			const s = state.truncStreak;
			const nextTruncStreak = Math.min(3, s + 1);
			if (s === 0) {
				const kind: HintCode =
					receipt.primaryTool === "write" || receipt.primaryTool === "edit"
						? "trunc_write"
						: facts.trustedBudgetHit
							? "trunc_cm_marked"
							: "trunc_cm_unmarked";
				return {
					...base,
					kind,
					nextTruncStreak,
					needsRecovery: true,
					allowExtraContinue: true,
				};
			}
			if (s === 1) {
				return {
					...base,
					kind: "trunc_second",
					nextTruncStreak,
					needsRecovery: true,
					allowExtraContinue: true,
				};
			}
			if (s === 2) {
				return {
					...base,
					kind: "trunc_stop",
					nextTruncStreak,
					needsRecovery: false,
					allowExtraContinue: false,
				};
			}
			return {
				...base,
				kind: "none",
				nextTruncStreak,
				needsRecovery: false,
				allowExtraContinue: false,
			};
		}
		if (receipt.status === "text_only") {
			const s = state.truncStreak;
			const nextTruncStreak = Math.min(3, s + 1);
			if (s < 2) {
				return {
					...base,
					kind: "text_trunc",
					nextTruncStreak,
					needsRecovery: true,
					allowExtraContinue: true,
				};
			}
			return {
				...base,
				kind: "none",
				nextTruncStreak,
			};
		}
	}

	// 4. Non-length missing required argument on a tool call.
	if (
		facts.stopReason !== "length" &&
		receipt.missingRequiredKey &&
		receipt.missingRequiredKey.length > 0
	) {
		return {
			...base,
			kind: "missing_arg",
			missingKey: receipt.missingRequiredKey,
			needsRecovery: true,
			allowExtraContinue: true,
		};
	}

	// 5. Deterministic unique syntax/parse location (unless adapter already emitted it).
	if (
		facts.parseError &&
		Number.isInteger(facts.parseError.line) &&
		facts.parseError.line >= 1 &&
		Number.isInteger(facts.parseError.col) &&
		facts.parseError.col >= 1 &&
		facts.parseError.alreadyReportedByAdapter !== true
	) {
		return {
			...base,
			kind: "syntax_loc",
			line: facts.parseError.line,
			col: facts.parseError.col,
			fixCode: facts.parseError.fixCode,
		};
	}

	// 6. Repeated identical failure/output or comment-spill stagnation on 3rd+ consecutive budget hit.
	// Use independent suppression flags so comment_spill never masks identical-output loops.
	if (
		progress.budgetHitStreak === 3 &&
		progress.isDuplicateFailure &&
		!progress.hasNewFact &&
		!progress.repeatHintEmitted
	) {
		return {
			...base,
			kind: "repeat_fail",
			repeatKind: progress.repeatKind ?? "error",
			nextRepeatHintEmitted: true,
		};
	}
	if (
		progress.budgetHitStreak === 3 &&
		progress.commentSpillStreak >= 2 &&
		progress.commentSpillHintEmitted !== true
	) {
		return {
			...base,
			kind: "repeat_fail",
			repeatKind: "comment_spill",
			nextCommentSpillHintEmitted: true,
			nextCommentSpillStreak: 0,
		};
	}

	// 7. Clean completion or new observation resets truncation streak.
	const resetTrunc =
		(facts.stopReason !== "length" &&
			(receipt.status === "executed" ||
				receipt.status === "text_only" ||
				progress.hasNewFact)) ||
		progress.hasNewFact;

	return {
		...base,
		kind: "none",
		nextTruncStreak: resetTrunc ? 0 : state.truncStreak,
	};
}

export function stepIncident(input: IncidentStepInput): IncidentStepResult {
	const { state, facts } = input;
	const eventKey = facts.messageEntryId
		? `${facts.sessionId}:${facts.branchId}:${facts.messageEntryId}`
		: "";
	if (eventKey && state.seenEventIds.includes(eventKey)) {
		const emptyReceipt: BatchReceipt = {
			status: facts.calls.length === 0 ? "text_only" : "unknown",
			itemStatuses: [],
			primaryTool: facts.calls[0]?.toolName ?? "",
			partialCause: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			savedCallIndex: undefined,
			missingRequiredKey: undefined,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: false,
			reason: "deduplicated",
		};
		const noopProgress: ProgressUpdate = {
			budgetHitStreak: state.budgetHitStreak,
			isDuplicateFailure: false,
			duplicateFailureCount: state.duplicateFailureCount,
			lastFailure: state.lastFailure,
			repeatHintEmitted: state.repeatHintEmitted,
			commentSpillHintEmitted: state.commentSpillHintEmitted === true,
			commentSpillStreak: state.commentSpillStreak ?? 0,
			hasNewFact: false,
			envEpoch: state.envEpoch,
		};
		const noopAction: ActionChoice = {
			kind: "none",
			tool: "",
			partialCause: undefined,
			repeatKind: undefined,
			nextPhase: state.phase,
			nextTruncStreak: state.truncStreak,
			needsRecovery: false,
			allowExtraContinue: false,
			deadlineContinue: false,
			remainingSec: undefined,
			savedCallIndex: undefined,
			finishedCount: undefined,
			failedIndex: undefined,
			line: undefined,
			col: undefined,
			fixCode: undefined,
			missingKey: undefined,
			hostAlreadyReportedNotRun: false,
			hostAlreadyGaveNextAction: false,
			nextRepeatHintEmitted: state.repeatHintEmitted,
			nextCommentSpillHintEmitted: state.commentSpillHintEmitted === true,
			nextCommentSpillStreak: state.commentSpillStreak ?? 0,
		};
		return {
			state,
			receipt: emptyReceipt,
			progress: noopProgress,
			action: noopAction,
			hint: {
				code: "none",
				text: "",
				bytes: 0,
				serializedBytes: 0,
				omitted: true,
			},
			continueExtra: false,
			deadlineContinue: false,
			triggered: "none",
			deduplicated: true,
		};
	}

	const receipt = resolveReceipt({
		calls: facts.calls,
		results: facts.results,
		stopReason: facts.stopReason,
		trustedSource: facts.trustedSource,
	});
	const progress = updateProgress(state, facts);
	const action = chooseAction({ state, facts, receipt, progress });

	const hint = formatHint({
		kind: action.kind,
		tool: action.tool,
		...(action.partialCause ? { partialCause: action.partialCause } : {}),
		...(action.repeatKind ? { repeatKind: action.repeatKind } : {}),
		...(action.finishedCount !== undefined
			? { finishedCount: action.finishedCount }
			: {}),
		...(action.failedIndex !== undefined
			? { failedIndex: action.failedIndex }
			: {}),
		...(action.savedCallIndex !== undefined
			? { savedCallIndex: action.savedCallIndex }
			: {}),
		...(action.remainingSec !== undefined
			? { remainingSec: action.remainingSec }
			: {}),
		...(action.line !== undefined ? { line: action.line } : {}),
		...(action.col !== undefined ? { col: action.col } : {}),
		...(action.fixCode !== undefined ? { fixCode: action.fixCode } : {}),
		...(action.missingKey !== undefined
			? { missingKey: action.missingKey }
			: {}),
		hostAlreadyReportedNotRun: action.hostAlreadyReportedNotRun,
		hostAlreadyGaveNextAction: action.hostAlreadyGaveNextAction,
		...(facts.freeBytes !== undefined ? { freeBytes: facts.freeBytes } : {}),
		...(facts.separator !== undefined ? { separator: facts.separator } : {}),
	});

	const hasReliableId = eventKey.length > 0;
	const natural = facts.willContinue;
	const external = facts.externalContinue;
	const continueExtra =
		hasReliableId &&
		action.needsRecovery &&
		action.allowExtraContinue &&
		!natural &&
		!external &&
		!state.extraContinueUsed &&
		action.nextPhase === "ACTIVE" &&
		receipt.status !== "unknown" &&
		hint.text.length > 0;

	const deadlineContinue =
		action.deadlineContinue &&
		!natural &&
		!external &&
		action.nextPhase === "SOFT_CONCLUDE";

	const nextSeen = eventKey
		? [...state.seenEventIds, eventKey].slice(-MAX_SEEN_EVENT_IDS)
		: state.seenEventIds;

	const nextState: IncidentState = {
		phase: action.nextPhase,
		truncStreak: action.nextTruncStreak,
		budgetHitStreak: progress.budgetHitStreak,
		extraContinueUsed: state.extraContinueUsed || continueExtra,
		repeatHintEmitted: action.nextRepeatHintEmitted,
		commentSpillHintEmitted: action.nextCommentSpillHintEmitted === true,
		commentSpillStreak: action.nextCommentSpillStreak,
		duplicateFailureCount: progress.duplicateFailureCount,
		lastFailure: progress.lastFailure,
		envEpoch: progress.envEpoch,
		seenEventIds: nextSeen,
		lastBranchId: facts.branchId || state.lastBranchId,
	};

	const triggered: "none" | "budget" | "deadline" =
		action.kind === "deadline"
			? "deadline"
			: hint.text.length > 0 || continueExtra
				? "budget"
				: "none";

	return {
		state: nextState,
		receipt,
		progress,
		action,
		hint,
		continueExtra,
		deadlineContinue,
		triggered,
		deduplicated: false,
	};
}
