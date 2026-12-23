// L2: Streaming BashOperations decorator with graduated survival termination,
// structured receipts, and codemode deadline guard.
// Module deps: mod.spill, mod.hazard ONLY (NO import from mod.config or mod.entropy!).

import { randomBytes } from "node:crypto";
import {
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	sliceUtf8HeadTail,
} from "../core/entropy.ts";
import {
	atomicSpillBytes,
	buildCtxPtrRecord,
	CTX_PTR_MARKER,
	type CtxPtrRecord,
	enforceSessionQuota,
	fitCtxPtrHeader,
	getDefaultSpillDir,
	readSpillTextIfReadable,
	readTailTextIfReadable,
	removeSpillFile,
	resolveSpillPaths,
	verifyExistingSpillReadable,
} from "../core/spill.ts";
import {
	type AdmitMixedToolInput,
	type AdmitMixedToolOutput,
	type AdmitToolInput,
	type AdmitToolOutput,
	admitMixedToolBlocks,
	admitToolOutput,
	allocateRuns,
	assembleSpillView,
	B_0,
	B_CAP,
	B_DEREF,
	B_MIN,
	buildInlineDigest,
	type CtxPolicy,
	clampUnit,
	collectOutputAnchors,
	computeAdmitBudget,
	deriveCtxPolicy,
	deriveFailFastPolicy,
	extractGenericAnchors,
	type FailFastPolicy,
	foldLowEntropyText,
	type HardCaps,
	isSpillDerefCommand,
	type ModelCompatMetadata,
	type ModelCostMetadata,
	type ModelMetadataLike,
	measureTextView,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
	type SpillPaths,
	type SpillStatus,
	sanitizeToken,
	shouldBypassNested,
	sigmoid,
	sliceDerefView,
	type ToolContentBlockLike,
	W_REF,
} from "./admission.ts";
import {
	type BashOperationsLike,
	type CommandFamilyProfile,
	classifyCommandFamily,
	computePhiSuspicion,
	computeWallHazard,
	createHazardStreamState,
	DEFAULT_WATCHDOG_TICK_MS,
	evaluateSurvivalState,
	formatTimeoutReceipt,
	type HazardStreamState,
	type LivenessEvent,
	type LivenessPhase,
	MAX_COMMAND_FAMILIES,
	MAX_WATCHDOG_CAPTURE_BYTES,
	PROGRAM_TIMEOUT_TAIL_BYTES,
	type ProgramTimeoutReceipt,
	RING_CAPACITY,
	recordChunkInterval,
	type SurvivalEvaluation,
	stepWatchdogTick,
	type TerminationReason,
	updateFamilyQuantile,
	type WatchdogWrapOptions,
	wrapBashOperations,
} from "./process.ts";

export {
	type AdmitMixedToolInput,
	type AdmitMixedToolOutput,
	type AdmitToolInput,
	type AdmitToolOutput,
	admitMixedToolBlocks,
	admitToolOutput,
	assembleSpillView,
	atomicSpillBytes,
	B_0,
	B_CAP,
	B_DEREF,
	B_MIN,
	type BashOperationsLike,
	buildCtxPtrRecord,
	buildInlineDigest,
	type CommandFamilyProfile,
	CTX_PTR_MARKER,
	type CtxPolicy,
	type CtxPtrRecord,
	clampUnit,
	classifyCommandFamily,
	collectOutputAnchors,
	computeAdmitBudget,
	computeEffectiveEntropy,
	computeGzRatio,
	computePhiSuspicion,
	computeUniqLineRatio,
	computeWallHazard,
	createHazardStreamState,
	DEFAULT_WATCHDOG_TICK_MS,
	deriveCtxPolicy,
	deriveFailFastPolicy,
	evaluateSurvivalState,
	extractGenericAnchors,
	type FailFastPolicy,
	fitCtxPtrHeader,
	foldLowEntropyText,
	formatTimeoutReceipt,
	getDefaultSpillDir,
	type HardCaps,
	type HazardStreamState,
	isSpillDerefCommand,
	type LivenessEvent,
	type LivenessPhase,
	MAX_COMMAND_FAMILIES,
	MAX_WATCHDOG_CAPTURE_BYTES,
	type ModelCompatMetadata,
	type ModelCostMetadata,
	type ModelMetadataLike,
	PROGRAM_TIMEOUT_TAIL_BYTES,
	type ProgramTimeoutReceipt,
	RING_CAPACITY,
	type RuntimeConfig,
	type RuntimeConfigInput,
	readSpillTextIfReadable,
	readTailTextIfReadable,
	recordChunkInterval,
	removeSpillFile,
	resolveRuntimeConfig,
	resolveSpillPaths,
	type SpillPaths,
	type SpillStatus,
	type SurvivalEvaluation,
	sanitizeToken,
	shouldBypassNested,
	sigmoid,
	sliceDerefView,
	sliceUtf8HeadTail,
	stepWatchdogTick,
	type TerminationReason,
	type ToolContentBlockLike,
	updateFamilyQuantile,
	verifyExistingSpillReadable,
	W_REF,
	type WatchdogWrapOptions,
	wrapBashOperations,
};

export const DEFAULT_CODEMODE_TIMEOUT_MS = 90_000;
export const MAX_CODEMODE_SUMMARY_BYTES = 16_384;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const CODEMODE_OPTIONS_PREFIX = "// @options:";
const MAX_CODEMODE_TIMEOUT_MS = 2_147_483_647;
const SUPPORTED_CODEMODE_OPTION_KEYS = new Set([
	"max_output_tokens",
	"timeout_ms",
]);

function parseScriptHeader(code: string):
	| { readonly kind: "none"; readonly eol: string }
	| { readonly kind: "invalid"; readonly error: string }
	| {
			readonly kind: "valid";
			readonly options: Record<string, unknown>;
			readonly timeoutMs: number | undefined;
			readonly maxOutputTokens: number | undefined;
			readonly rest: string;
			readonly eol: string;
	  } {
	if (code.trim() === "") {
		return { kind: "invalid", error: "empty source" };
	}
	const lines = code.split("\n");
	const misplaced = lines.findIndex(
		(line, index) =>
			index > 0 && line.trimStart().startsWith(CODEMODE_OPTIONS_PREFIX),
	);
	if (misplaced !== -1) {
		return {
			kind: "invalid",
			error: `misplaced @options on line ${misplaced + 1}`,
		};
	}
	const eol = code.includes("\r\n") ? "\r\n" : "\n";
	const newlineIdx = code.indexOf("\n");
	const firstLine = (lines[0] ?? "").replace(/\r$/, "");
	const trimmed = firstLine.trimStart();
	if (!trimmed.startsWith(CODEMODE_OPTIONS_PREFIX)) {
		return { kind: "none", eol };
	}
	const rest = newlineIdx === -1 ? "" : code.slice(newlineIdx);
	if (rest.trim() === "") {
		return { kind: "invalid", error: "@options must be followed by source" };
	}
	const directive = trimmed.slice(CODEMODE_OPTIONS_PREFIX.length).trim();
	if (directive === "") {
		return { kind: "invalid", error: "empty @options directive" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(directive);
	} catch {
		return { kind: "invalid", error: "invalid @options JSON" };
	}
	if (!isPlainRecord(parsed)) {
		return { kind: "invalid", error: "@options must be a JSON object" };
	}
	for (const key of Object.keys(parsed)) {
		if (!SUPPORTED_CODEMODE_OPTION_KEYS.has(key)) {
			return { kind: "invalid", error: `unsupported @options key '${key}'` };
		}
	}
	let maxOutputTokens: number | undefined;
	if (parsed.max_output_tokens !== undefined) {
		const v = parsed.max_output_tokens;
		if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
			return { kind: "invalid", error: "invalid max_output_tokens" };
		}
		maxOutputTokens = v;
	}
	let timeoutMs: number | undefined;
	if (parsed.timeout_ms !== undefined) {
		const v = parsed.timeout_ms;
		if (
			typeof v !== "number" ||
			!Number.isSafeInteger(v) ||
			v <= 0 ||
			v > MAX_CODEMODE_TIMEOUT_MS
		) {
			return { kind: "invalid", error: "invalid timeout_ms" };
		}
		timeoutMs = v;
	}
	return {
		kind: "valid",
		options: parsed,
		timeoutMs,
		maxOutputTokens,
		rest,
		eol,
	};
}

export function extractCodemodeTimeoutMs(code: string): number | undefined {
	const parsed = parseScriptHeader(code);
	return parsed.kind === "valid" ? parsed.timeoutMs : undefined;
}

export function patchCodemodeOptions(
	code: string,
	maxTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
): string {
	if (
		typeof maxTimeoutMs !== "number" ||
		!Number.isSafeInteger(maxTimeoutMs) ||
		maxTimeoutMs < 1 ||
		maxTimeoutMs > MAX_CODEMODE_TIMEOUT_MS
	) {
		throw new RangeError(
			`maxCodemodeMs must be an integer in [1, ${MAX_CODEMODE_TIMEOUT_MS}]`,
		);
	}
	const parsed = parseScriptHeader(code);
	if (parsed.kind === "invalid") {
		return code;
	}
	if (parsed.kind === "valid") {
		const nextTimeout =
			parsed.timeoutMs !== undefined
				? Math.min(parsed.timeoutMs, maxTimeoutMs)
				: maxTimeoutMs;
		const merged: Record<string, unknown> = {
			...parsed.options,
			timeout_ms: nextTimeout,
		};
		const lineEnding =
			code.includes("\r\n") && parsed.rest.startsWith("\n") ? "\r" : "";
		return `// @options: ${JSON.stringify(merged)}${lineEnding}${parsed.rest}`;
	}
	return `// @options: ${JSON.stringify({ timeout_ms: maxTimeoutMs })}${parsed.eol}${code}`;
}

export function detectCodemodeTimeoutText(
	combinedText: string,
	opts?: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly sessionId?: string;
		readonly fullOutputPath?: string;
	},
): {
	readonly timedOut: boolean;
	readonly timeoutMs?: number;
	readonly observedWallMs?: number;
	readonly timeoutStage?: "queue" | "execution";
	readonly fromSpill: boolean;
} {
	const extractMs = (text: string): number | undefined => {
		const m =
			/(?:Script|Execution) timed out(?::[^\n]*?)?\s+after (\d+)\s*ms/i.exec(
				text,
			);
		if (!m?.[1]) return undefined;
		const n = Number(m[1]);
		return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
	};
	const wallMatch = /Wall time (\d+(?:\.\d+)?) seconds/i.exec(combinedText);
	const observedWallMs =
		wallMatch?.[1] !== undefined
			? Math.round(Number(wallMatch[1]) * 1000)
			: undefined;

	const classifyAuthoritativeError = (
		text: string,
	): {
		readonly decided: boolean;
		readonly timedOut: boolean;
		readonly timeoutMs?: number;
		readonly timeoutStage?: "queue" | "execution";
	} => {
		let lastCause: string | undefined;
		const rx = /(?:^|\n)Script error:\n([^\n]+)/g;
		for (const match of text.matchAll(rx)) {
			if (match[1] !== undefined) {
				lastCause = match[1].trim();
			}
		}
		if (lastCause === undefined) {
			return { decided: false, timedOut: false };
		}
		if (/^Script timed out(?::|\b)/i.test(lastCause)) {
			const timeoutMs = extractMs(lastCause) ?? extractMs(text);
			const timeoutStage = /waiting for a free codemode worker/i.test(lastCause)
				? "queue"
				: "execution";
			return {
				decided: true,
				timedOut: true,
				timeoutStage,
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
			};
		}
		return { decided: true, timedOut: false };
	};

	const matchStandaloneTimeoutLine = (
		text: string,
	): {
		readonly matched: boolean;
		readonly timeoutMs?: number;
		readonly timeoutStage?: "queue" | "execution";
	} => {
		const m = /(?:^|\n)(Script timed out(?::|\b)[^\n]*)/.exec(text);
		if (!m?.[1]) return { matched: false };
		const timeoutMs = extractMs(m[1]) ?? extractMs(text);
		const timeoutStage = /waiting for a free codemode worker/i.test(m[1])
			? "queue"
			: "execution";
		return {
			matched: true,
			timeoutStage,
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
		};
	};

	const visibleInline = combinedText.includes("Script timed out");

	if (opts?.fullOutputPath) {
		const fullTail = readTailTextIfReadable(opts.fullOutputPath, 65_536);
		if (fullTail !== null) {
			const classified = classifyAuthoritativeError(fullTail);
			if (classified.decided) {
				return {
					timedOut: classified.timedOut,
					...(classified.timeoutMs !== undefined
						? { timeoutMs: classified.timeoutMs }
						: {}),
					...(observedWallMs !== undefined ? { observedWallMs } : {}),
					...(classified.timeoutStage
						? { timeoutStage: classified.timeoutStage }
						: {}),
					fromSpill: classified.timedOut && !visibleInline,
				};
			}
			const standalone = matchStandaloneTimeoutLine(fullTail);
			if (standalone.matched) {
				return {
					timedOut: true,
					...(standalone.timeoutMs !== undefined
						? { timeoutMs: standalone.timeoutMs }
						: {}),
					...(observedWallMs !== undefined ? { observedWallMs } : {}),
					...(standalone.timeoutStage
						? { timeoutStage: standalone.timeoutStage }
						: {}),
					fromSpill: !visibleInline,
				};
			}
		}
	}

	const firstLine = combinedText.split("\n", 1)[0] ?? "";
	if (firstLine.includes(CTX_PTR_MARKER)) {
		try {
			const parsed: unknown = JSON.parse(firstLine);
			if (isPlainRecord(parsed) && typeof parsed.ptr === "string") {
				const spilled = readSpillTextIfReadable(
					parsed as unknown as CtxPtrRecord,
					opts,
				);
				if (spilled !== null) {
					const classified = classifyAuthoritativeError(spilled);
					if (classified.decided) {
						return {
							timedOut: classified.timedOut,
							...(classified.timeoutMs !== undefined
								? { timeoutMs: classified.timeoutMs }
								: {}),
							...(observedWallMs !== undefined ? { observedWallMs } : {}),
							...(classified.timeoutStage
								? { timeoutStage: classified.timeoutStage }
								: {}),
							fromSpill: classified.timedOut && !visibleInline,
						};
					}
					const standalone = matchStandaloneTimeoutLine(spilled);
					if (standalone.matched) {
						return {
							timedOut: true,
							...(standalone.timeoutMs !== undefined
								? { timeoutMs: standalone.timeoutMs }
								: {}),
							...(observedWallMs !== undefined ? { observedWallMs } : {}),
							...(standalone.timeoutStage
								? { timeoutStage: standalone.timeoutStage }
								: {}),
							fromSpill: !visibleInline,
						};
					}
				}
			}
		} catch {
			// Ignore malformed JSON header.
		}
	}

	const inlineClassified = classifyAuthoritativeError(combinedText);
	if (inlineClassified.decided) {
		return {
			timedOut: inlineClassified.timedOut,
			...(inlineClassified.timeoutMs !== undefined
				? { timeoutMs: inlineClassified.timeoutMs }
				: {}),
			...(observedWallMs !== undefined ? { observedWallMs } : {}),
			...(inlineClassified.timeoutStage
				? { timeoutStage: inlineClassified.timeoutStage }
				: {}),
			fromSpill: false,
		};
	}

	const inlineStandalone = matchStandaloneTimeoutLine(combinedText);
	if (inlineStandalone.matched) {
		return {
			timedOut: true,
			...(inlineStandalone.timeoutMs !== undefined
				? { timeoutMs: inlineStandalone.timeoutMs }
				: {}),
			...(observedWallMs !== undefined ? { observedWallMs } : {}),
			...(inlineStandalone.timeoutStage
				? { timeoutStage: inlineStandalone.timeoutStage }
				: {}),
			fromSpill: false,
		};
	}

	return {
		timedOut: false,
		...(observedWallMs !== undefined ? { observedWallMs } : {}),
		fromSpill: false,
	};
}

export interface CodemodeSummaryOptions {
	readonly maxBytes?: number;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly turnIndex?: number;
	readonly callId?: string;
	readonly includeTimeoutNote?: boolean;
	readonly observedWallMs?: number;
	readonly timeoutStage?: "queue" | "execution";
}

function buildCompactCallList(details: unknown): Array<{
	id: string;
	name: string;
	status: string;
	durationMs?: number;
}> | null {
	if (!isPlainRecord(details) || !Array.isArray(details.calls)) {
		return null;
	}
	const completed: Array<{
		id: string;
		name: string;
		status: string;
		durationMs?: number;
	}> = [];
	for (const item of details.calls) {
		if (!isPlainRecord(item)) continue;
		const id = typeof item.id === "string" ? item.id : "unknown";
		const name = typeof item.name === "string" ? item.name : "unknown";
		const status = typeof item.status === "string" ? item.status : "unknown";
		const durationMs =
			typeof item.durationMs === "number" && Number.isFinite(item.durationMs)
				? Math.round(item.durationMs)
				: undefined;
		completed.push({
			id,
			name,
			status,
			...(durationMs !== undefined ? { durationMs } : {}),
		});
	}
	return completed;
}

function measureInlineCodemodeSummary(
	details: unknown,
	scriptTimeoutMs?: number,
	includeTimeoutNote?: boolean,
	observedWallMs?: number,
	timeoutStage?: "queue" | "execution",
): string | null {
	const completed = buildCompactCallList(details);
	if (completed === null) return null;
	const timeoutVal =
		scriptTimeoutMs !== undefined &&
		Number.isFinite(scriptTimeoutMs) &&
		scriptTimeoutMs > 0
			? Math.trunc(scriptTimeoutMs)
			: undefined;
	return JSON.stringify({
		domain: "program",
		timed_out: true,
		...(timeoutVal !== undefined ? { script_timeout_ms: timeoutVal } : {}),
		...(observedWallMs !== undefined
			? { observed_wall_ms: observedWallMs }
			: {}),
		...(timeoutStage ? { timeout_stage: timeoutStage } : {}),
		...(includeTimeoutNote ? { timeout_note: "Script timed out" } : {}),
		total_calls: completed.length,
		omitted_calls: 0,
		completed_calls: completed,
	});
}

function formatCodemodeSummaryInternal(
	details: unknown,
	scriptTimeoutMs?: number,
	opts?: CodemodeSummaryOptions,
): {
	readonly summary: string;
	readonly writtenCallsHostPath: string | null;
} | null {
	const completed = buildCompactCallList(details);
	if (
		completed === null ||
		!isPlainRecord(details) ||
		!Array.isArray(details.calls)
	) {
		return null;
	}

	const timeoutVal =
		scriptTimeoutMs !== undefined &&
		Number.isFinite(scriptTimeoutMs) &&
		scriptTimeoutMs > 0
			? Math.trunc(scriptTimeoutMs)
			: undefined;
	const basePayload = {
		domain: "program" as const,
		timed_out: true as const,
		...(timeoutVal !== undefined ? { script_timeout_ms: timeoutVal } : {}),
		...(opts?.observedWallMs !== undefined
			? { observed_wall_ms: opts.observedWallMs }
			: {}),
		...(opts?.timeoutStage ? { timeout_stage: opts.timeoutStage } : {}),
		...(opts?.includeTimeoutNote ? { timeout_note: "Script timed out" } : {}),
	};
	const fullJson = JSON.stringify({
		...basePayload,
		total_calls: completed.length,
		omitted_calls: 0,
		completed_calls: completed,
	});
	const maxBytes =
		opts?.maxBytes !== undefined &&
		Number.isFinite(opts.maxBytes) &&
		opts.maxBytes > 0
			? Math.trunc(opts.maxBytes)
			: MAX_CODEMODE_SUMMARY_BYTES;
	if (Buffer.byteLength(fullJson, "utf8") <= maxBytes) {
		return { summary: fullJson, writtenCallsHostPath: null };
	}

	let callsPtr: string | null = null;
	let callsHostPath: string | null = null;
	const effectiveSpillDir = opts?.spillDir?.trim() || getDefaultSpillDir();
	const rawCallsBuf = Buffer.from(JSON.stringify(details.calls), "utf8");
	const quota = enforceSessionQuota({
		spillDir: effectiveSpillDir,
		...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts?.flat !== undefined ? { flat: opts.flat } : {}),
		bytes: rawCallsBuf.length,
		action: "reserve",
	});
	if (quota.allowed) {
		let committed = false;
		const baseCallId = `${opts?.callId ?? `codemode_${Date.now()}`}_calls`;
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const suffix = `${process.pid.toString(36)}${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
			const paths = resolveSpillPaths({
				spillDir: effectiveSpillDir,
				...(opts?.displayDir ? { displayDir: opts.displayDir } : {}),
				...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
				...(opts?.flat !== undefined ? { flat: opts.flat } : {}),
				uniqueSuffix: suffix,
				turnIndex: opts?.turnIndex ?? 0,
				callId: baseCallId,
				ext: "json",
			});
			if (!paths.hostPath) break;
			try {
				atomicSpillBytes(paths.hostPath, rawCallsBuf, { exclusive: true });
				callsPtr = paths.displayPtr;
				callsHostPath = paths.hostPath;
				committed = true;
				enforceSessionQuota({
					spillDir: effectiveSpillDir,
					...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
					...(opts?.flat !== undefined ? { flat: opts.flat } : {}),
					bytes: rawCallsBuf.length,
					action: "commit",
				});
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				callsPtr = null;
				callsHostPath = null;
				if (code !== "EEXIST") break;
			}
		}
		if (!committed) {
			enforceSessionQuota({
				spillDir: effectiveSpillDir,
				...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
				...(opts?.flat !== undefined ? { flat: opts.flat } : {}),
				bytes: rawCallsBuf.length,
				action: "release",
			});
		}
	}

	const buildBounded = (k: number, ptrValue: string | null): string => {
		const headCount = Math.ceil(k / 2);
		const tailCount = k - headCount;
		const subset =
			k === 0
				? []
				: tailCount > 0
					? [...completed.slice(0, headCount), ...completed.slice(-tailCount)]
					: completed.slice(0, headCount);
		const omitted = completed.length - subset.length;
		return JSON.stringify({
			...basePayload,
			total_calls: completed.length,
			omitted_calls: omitted,
			...(ptrValue
				? { calls_ptr: ptrValue }
				: omitted > 0
					? { calls_archived: false }
					: {}),
			completed_calls: subset,
		});
	};

	const zeroWithPtr = buildBounded(0, callsPtr);
	if (!callsPtr || Buffer.byteLength(zeroWithPtr, "utf8") > maxBytes) {
		if (callsHostPath) {
			removeSpillFile(callsHostPath);
			callsHostPath = null;
		}
		callsPtr = null;
		const fallbacks = [
			buildBounded(0, null),
			JSON.stringify({
				domain: "program",
				timed_out: true,
				...(timeoutVal !== undefined ? { script_timeout_ms: timeoutVal } : {}),
				total_calls: completed.length,
				omitted_calls: completed.length,
				calls_archived: false,
				completed_calls: [],
			}),
			JSON.stringify({
				domain: "program",
				timed_out: true,
				...(timeoutVal !== undefined ? { script_timeout_ms: timeoutVal } : {}),
				total_calls: completed.length,
				omitted_calls: completed.length,
				completed_calls: [],
			}),
			JSON.stringify({
				domain: "program",
				timed_out: true,
				...(timeoutVal !== undefined ? { script_timeout_ms: timeoutVal } : {}),
				completed_calls: [],
			}),
		];
		for (const candidate of fallbacks) {
			if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
				return { summary: candidate, writtenCallsHostPath: null };
			}
		}
		return null;
	}

	let lo = 0;
	let hi = completed.length;
	let best = zeroWithPtr;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate = buildBounded(mid, callsPtr);
		if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
			best = candidate;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return { summary: best, writtenCallsHostPath: callsHostPath };
}

export function formatCodemodeSummary(
	details: unknown,
	scriptTimeoutMs?: number,
	opts?: CodemodeSummaryOptions,
): string | null {
	return (
		formatCodemodeSummaryInternal(details, scriptTimeoutMs, opts)?.summary ??
		null
	);
}

const SLICE_SEP_LOCAL = "\n---slice---\n";

export interface ContentBlockForSummaryLike {
	readonly type: string;
	readonly text?: string;
	readonly [key: string]: unknown;
}

function replaceTextBlocksPreservingOrder(
	original: readonly ContentBlockForSummaryLike[],
	nextBody: string,
	summary: string,
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	let placedBody = false;
	for (const part of original) {
		if (part.type === "text" && typeof part.text === "string") {
			if (!placedBody) {
				out.push({ type: "text", text: nextBody });
				placedBody = true;
			} else if (out.some((b) => b.type !== "text")) {
				// Keep a trailing stub in place so text after an image never moves before it.
				out.push({ type: "text", text: "[see ctx_ptr above]" });
			}
		} else {
			out.push({ ...part });
		}
	}
	out.push({ type: "text", text: summary });
	return out;
}

export function fitContentAndCodemodeSummary(opts: {
	readonly content: readonly ContentBlockForSummaryLike[];
	readonly details: unknown;
	readonly scriptTimeoutMs?: number;
	readonly windowBudgetBytes: number;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly turnIndex?: number;
	readonly callId?: string;
	readonly cmdSig?: string;
	readonly includeTimeoutNote?: boolean;
	readonly observedWallMs?: number;
	readonly timeoutStage?: "queue" | "execution";
}): {
	readonly content: readonly Record<string, unknown>[];
	readonly summary: string;
	readonly bodyText: string;
} | null {
	const windowCap = Math.max(0, Math.trunc(opts.windowBudgetBytes));
	if (windowCap <= 0) return null;

	// Avoid emitting duplicate summaries when hooks run multiple times.
	const existingSummaryIdx = opts.content.findIndex(
		(p) =>
			p.type === "text" &&
			typeof p.text === "string" &&
			p.text.startsWith('{"domain":"program","timed_out":true'),
	);
	const baseContent =
		existingSummaryIdx >= 0
			? opts.content.filter((_, i) => i !== existingSummaryIdx)
			: opts.content;
	if (existingSummaryIdx >= 0) {
		const existingSummary = opts.content[existingSummaryIdx]?.text ?? "";
		const parts = opts.content
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text ?? "");
		if (measureTextView(parts) <= windowCap) {
			return {
				content: opts.content.map((p) => ({ ...p })),
				summary: existingSummary,
				bodyText: baseContent
					.filter((p) => p.type === "text" && typeof p.text === "string")
					.map((p) => p.text ?? "")
					.join("\n"),
			};
		}
	}

	const textParts: string[] = [];
	for (const part of baseContent) {
		if (part.type === "text" && typeof part.text === "string") {
			textParts.push(part.text);
		}
	}
	const joinedExisting = textParts.join("\n");
	const existingTextBytes = measureTextView(textParts);
	const freeBytes =
		windowCap - existingTextBytes - (textParts.length > 0 ? 1 : 0);

	const summaryBaseOpts: CodemodeSummaryOptions = {
		...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts.flat !== undefined ? { flat: opts.flat } : {}),
		...(opts.turnIndex !== undefined ? { turnIndex: opts.turnIndex } : {}),
		...(opts.callId ? { callId: opts.callId } : {}),
		...(opts.includeTimeoutNote ? { includeTimeoutNote: true } : {}),
		...(opts.observedWallMs !== undefined
			? { observedWallMs: opts.observedWallMs }
			: {}),
		...(opts.timeoutStage ? { timeoutStage: opts.timeoutStage } : {}),
	};

	// Zero-I/O check: if the complete unspilled summary fits inside freeBytes, append directly.
	if (freeBytes >= 82) {
		const inlineFull = measureInlineCodemodeSummary(
			opts.details,
			opts.scriptTimeoutMs,
			opts.includeTimeoutNote,
			opts.observedWallMs,
			opts.timeoutStage,
		);
		if (
			inlineFull !== null &&
			Buffer.byteLength(inlineFull, "utf8") <=
				Math.min(MAX_CODEMODE_SUMMARY_BYTES, freeBytes)
		) {
			return {
				content: [
					...baseContent.map((p) => ({ ...p })),
					{ type: "text", text: inlineFull },
				],
				summary: inlineFull,
				bodyText: joinedExisting,
			};
		}
	}

	const targetReserve = Math.min(
		MAX_CODEMODE_SUMMARY_BYTES,
		Math.min(2_048, Math.max(256, Math.floor(windowCap * 0.35))),
	);

	// Fast path: existing text leaves ample room for a bounded summary without shrinking body.
	if (freeBytes >= targetReserve) {
		const summaryMax = Math.min(MAX_CODEMODE_SUMMARY_BYTES, freeBytes);
		const builtSummary = formatCodemodeSummaryInternal(
			opts.details,
			opts.scriptTimeoutMs,
			{
				...summaryBaseOpts,
				maxBytes: summaryMax,
			},
		);
		if (!builtSummary) return null;
		return {
			content: [
				...baseContent.map((p) => ({ ...p })),
				{ type: "text", text: builtSummary.summary },
			],
			summary: builtSummary.summary,
			bodyText: joinedExisting,
		};
	}

	// Co-budget path via shared allocateRuns.
	const alloc = allocateRuns({
		sizes: [existingTextBytes, targetReserve],
		budgetBytes: windowCap,
		separatorCount: textParts.length > 0 ? 1 : 0,
	});
	const summaryMax = Math.min(
		MAX_CODEMODE_SUMMARY_BYTES,
		targetReserve,
		Math.max(alloc.shares[1] ?? 0, Math.min(128, Math.floor(windowCap * 0.5))),
	);
	const builtSummary = formatCodemodeSummaryInternal(
		opts.details,
		opts.scriptTimeoutMs,
		{
			...summaryBaseOpts,
			maxBytes: summaryMax,
		},
	);
	if (!builtSummary) return null;
	const { summary, writtenCallsHostPath } = builtSummary;

	const summaryBytes = Buffer.byteLength(summary, "utf8");
	const extraStubBytes =
		textParts.length > 1 && baseContent.some((b) => b.type !== "text")
			? (textParts.length - 1) *
				(Buffer.byteLength("[see ctx_ptr above]", "utf8") + 1)
			: 0;
	const bodyBudget = windowCap - summaryBytes - 1 - extraStubBytes;
	if (bodyBudget <= 0) {
		removeSpillFile(writtenCallsHostPath);
		return null;
	}
	if (existingTextBytes <= bodyBudget && textParts.length <= 1) {
		return {
			content: [
				...baseContent.map((p) => ({ ...p })),
				{ type: "text", text: summary },
			],
			summary,
			bodyText: joinedExisting,
		};
	}

	const sepLen = Buffer.byteLength(SLICE_SEP_LOCAL, "utf8");
	const firstLine = joinedExisting.split("\n", 1)[0] ?? "";

	// Case 1: Body was already spilled to disk as a verified CtxPtrRecord.
	if (textParts.length === 1 && firstLine.includes(CTX_PTR_MARKER)) {
		try {
			const parsed: unknown = JSON.parse(firstLine);
			if (isPlainRecord(parsed) && typeof parsed.ptr === "string") {
				const rec = parsed as unknown as CtxPtrRecord;
				const verified = verifyExistingSpillReadable(rec, {
					...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
					...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
					...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
				});
				if (verified) {
					const fitted =
						fitCtxPtrHeader(rec, Math.max(0, bodyBudget - sepLen - 64)) ??
						fitCtxPtrHeader(rec, bodyBudget);
					if (fitted) {
						const headerBytes = Buffer.byteLength(fitted.headerLine, "utf8");
						const rem = bodyBudget - headerBytes - sepLen;
						const afterFirst = joinedExisting.slice(firstLine.length);
						const sliceBody = afterFirst.startsWith(SLICE_SEP_LOCAL)
							? afterFirst.slice(SLICE_SEP_LOCAL.length)
							: afterFirst.replace(/^\n/, "");
						const nextBody =
							rem <= 0
								? fitted.headerLine
								: `${fitted.headerLine}${SLICE_SEP_LOCAL}${sliceUtf8HeadTail(sliceBody, rem, "\n...\n", 0.55)}`;
						const finalContent = replaceTextBlocksPreservingOrder(
							baseContent,
							nextBody,
							summary,
						);
						const finalParts = finalContent
							.filter((p) => p.type === "text" && typeof p.text === "string")
							.map((p) => p.text as string);
						if (measureTextView(finalParts) <= windowCap) {
							return {
								content: finalContent,
								summary,
								bodyText: nextBody,
							};
						}
					}
				}
			}
		} catch {
			// Fall through to fresh spill below.
		}
	}

	// Case 2: Persist full raw body via shared entropy/spill primitives.
	const rawBuf = Buffer.from(joinedExisting, "utf8");
	const gzRatio = computeGzRatio(rawBuf);
	const uniqRatio = computeUniqLineRatio(joinedExisting);
	const entropy = computeEffectiveEntropy(gzRatio, uniqRatio);
	const effectiveSpillDir = opts.spillDir?.trim() || getDefaultSpillDir();
	const built = buildCtxPtrRecord({
		rawData: rawBuf,
		turnIndex: opts.turnIndex ?? 0,
		callId: `${opts.callId ?? "codemode"}_body`,
		spillDir: effectiveSpillDir,
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts.flat !== undefined ? { flat: opts.flat } : {}),
		estTok: Math.ceil(joinedExisting.length * 0.42),
		gzRatio,
		uniqLineRatio: uniqRatio,
		entropy,
		exitCode: 1,
		...(opts.cmdSig ? { cmdSig: opts.cmdSig } : {}),
		anchors: [],
	});
	if (built.status === "failed") {
		removeSpillFile(writtenCallsHostPath);
		if (freeBytes >= 82) {
			const tinySummary = formatCodemodeSummary(
				opts.details,
				opts.scriptTimeoutMs,
				{
					...summaryBaseOpts,
					maxBytes: freeBytes,
				},
			);
			if (tinySummary) {
				return {
					content: [
						...baseContent.map((p) => ({ ...p })),
						{ type: "text", text: tinySummary },
					],
					summary: tinySummary,
					bodyText: joinedExisting,
				};
			}
		}
		return null;
	}

	const fitted =
		fitCtxPtrHeader(built.record, Math.max(0, bodyBudget - sepLen - 64)) ??
		fitCtxPtrHeader(built.record, bodyBudget);
	if (!fitted) {
		removeSpillFile(built.writtenHostPath);
		removeSpillFile(writtenCallsHostPath);
		return null;
	}
	const headerBytes = Buffer.byteLength(fitted.headerLine, "utf8");
	const rem = bodyBudget - headerBytes - sepLen;
	const omitBanner = `\n...[spilled ${rawBuf.length}B -> ${fitted.record.ptr}]...\n`;
	const digestSource =
		baseContent.some((b) => b.type !== "text") && textParts.length > 1
			? (textParts[0] ?? "")
			: joinedExisting;
	let digest =
		rem <= 0 ? "" : sliceUtf8HeadTail(digestSource, rem, omitBanner, 0.45);
	if (rem > 0 && Buffer.byteLength(digest, "utf8") > rem) {
		digest = sliceUtf8HeadTail(digest, rem, "\n...\n", 0.45);
	}
	const nextBody =
		rem <= 0
			? fitted.headerLine
			: `${fitted.headerLine}${SLICE_SEP_LOCAL}${digest}`;
	const finalContent = replaceTextBlocksPreservingOrder(
		baseContent,
		nextBody,
		summary,
	);
	const finalParts = finalContent
		.filter((p) => p.type === "text" && typeof p.text === "string")
		.map((p) => p.text as string);
	if (measureTextView(finalParts) > windowCap) {
		removeSpillFile(built.writtenHostPath);
		removeSpillFile(writtenCallsHostPath);
		return null;
	}
	return {
		content: finalContent,
		summary,
		bodyText: nextBody,
	};
}

export function guardCodemodeCall(opts?: { readonly maxTimeoutMs?: number }): {
	readonly patchScript: (code: string) => string;
	readonly summarizeTimeout: (
		details: unknown,
		combinedText: string,
		isError: boolean,
		summaryOpts?: CodemodeSummaryOptions,
	) => string | null;
	readonly maxTimeoutMs: number;
} {
	const maxTimeoutMs = opts?.maxTimeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS;
	return {
		maxTimeoutMs,
		patchScript: (code: string) => patchCodemodeOptions(code, maxTimeoutMs),
		summarizeTimeout: (
			details: unknown,
			combinedText: string,
			isError: boolean,
			summaryOpts?: CodemodeSummaryOptions,
		) => {
			if (!isError) return null;
			const fullOutputPath =
				isPlainRecord(details) && typeof details.fullOutputPath === "string"
					? details.fullOutputPath
					: undefined;
			const detection = detectCodemodeTimeoutText(combinedText, {
				...(summaryOpts?.spillDir ? { spillDir: summaryOpts.spillDir } : {}),
				...(summaryOpts?.displayDir
					? { displayDir: summaryOpts.displayDir }
					: {}),
				...(fullOutputPath ? { fullOutputPath } : {}),
			});
			if (!detection.timedOut) return null;
			return formatCodemodeSummary(
				details,
				detection.timeoutMs ?? maxTimeoutMs,
				{
					...summaryOpts,
					...(detection.fromSpill &&
					summaryOpts?.includeTimeoutNote === undefined
						? { includeTimeoutNote: true }
						: {}),
				},
			);
		},
	};
}
