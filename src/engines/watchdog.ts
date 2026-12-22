// L2: Streaming BashOperations decorator with graduated survival termination,
// structured receipts, and codemode deadline guard.
// Module deps: mod.spill, mod.hazard ONLY (NO import from mod.config or mod.entropy!).

import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import {
	atomicSpillBytes,
	buildCtxPtrRecord,
	CTX_PTR_MARKER,
	type CtxPtrRecord,
	fitCtxPtrHeader,
	getDefaultSpillDir,
	readSpillTextIfReadable,
	readTailTextIfReadable,
	removeSpillFile,
	resolveSpillPaths,
} from "../core/spill.ts";
import {
	classifyCommandFamily,
	createHazardStreamState,
	evaluateSurvivalState,
	type FailFastPolicy,
	type HardCaps,
	type HazardStreamState,
	type LivenessPhase,
	recordChunkInterval,
	type SurvivalEvaluation,
	type TerminationReason,
	updateFamilyQuantile,
} from "../estimators/hazard.ts";

export type { FailFastPolicy, HardCaps, LivenessPhase, SurvivalEvaluation };

export const PROGRAM_TIMEOUT_TAIL_BYTES = 2_048;
export const MAX_WATCHDOG_CAPTURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CODEMODE_TIMEOUT_MS = 90_000;
export const DEFAULT_WATCHDOG_TICK_MS = 250;
export const MAX_CODEMODE_SUMMARY_BYTES = 16_384;

export interface BashOperationsLike {
	readonly exec: (
		command: string,
		cwd: string,
		options: {
			readonly onData: (data: Buffer) => void;
			readonly signal?: AbortSignal;
			readonly timeout?: number;
			readonly env?: NodeJS.ProcessEnv;
		},
	) => Promise<{
		readonly exitCode: number | null;
	}>;
}

export interface ProgramTimeoutReceipt {
	readonly domain: "program";
	readonly timed_out: true;
	readonly exit_code: 124;
	readonly reason: TerminationReason;
	readonly elapsed_ms: number;
	readonly tail: string;
	readonly ptr: string | null;
	readonly output_truncated?: boolean;
	readonly captured_bytes?: number;
	readonly total_bytes?: number;
	readonly truncated_head_bytes?: number;
}

export interface LivenessEvent {
	readonly command: string;
	readonly phase: LivenessPhase;
	readonly previousPhase: LivenessPhase;
	readonly reason: TerminationReason;
	readonly liveness: number;
	readonly phiIdle: number;
	readonly hWall: number;
	readonly tSilentMs: number;
	readonly elapsedMs: number;
	readonly family: string;
}

export interface WatchdogWrapOptions {
	readonly strictness?: number;
	readonly hardCaps?: HardCaps;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly getSessionId?: () => string | undefined;
	readonly treatExitCode124AsTimeout?: boolean;
	readonly flat?: boolean;
	readonly getTurnIndex?: () => number;
	readonly getConfig?: () => {
		readonly strictness?: number;
		readonly hardCaps?: HardCaps;
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly sessionId?: string;
	};
	readonly tickIntervalMs?: number;
	readonly tailMaxBytes?: number;
	readonly maxCaptureBytes?: number;
	readonly now?: () => number;
	readonly familyQuantiles?: Map<string, number>;
	readonly onLiveness?: (event: LivenessEvent | null) => void;
	readonly policyOverride?: Partial<FailFastPolicy>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface RollingTailBuffer {
	push: (chunk: Buffer) => void;
	toBuffer: () => Buffer;
	capturedBytes: () => number;
	totalBytes: () => number;
}

function createRollingTailBuffer(maxBytes: number): RollingTailBuffer {
	const cap = Math.max(0, Math.trunc(maxBytes));
	const chunks: Buffer[] = [];
	let storedBytes = 0;
	let totalSeenBytes = 0;

	return {
		push: (chunk: Buffer) => {
			if (chunk.length === 0) return;
			totalSeenBytes += chunk.length;
			if (cap === 0) return;
			if (chunk.length >= cap) {
				chunks.length = 0;
				chunks.push(Buffer.from(chunk.subarray(chunk.length - cap)));
				storedBytes = cap;
				return;
			}
			chunks.push(Buffer.from(chunk));
			storedBytes += chunk.length;
			while (storedBytes > cap && chunks.length > 0) {
				const excess = storedBytes - cap;
				const first = chunks[0];
				if (!first) break;
				if (first.length <= excess) {
					chunks.shift();
					storedBytes -= first.length;
				} else {
					chunks[0] = first.subarray(excess);
					storedBytes -= excess;
				}
			}
		},
		toBuffer: () =>
			chunks.length === 0
				? Buffer.alloc(0)
				: Buffer.concat(chunks, storedBytes),
		capturedBytes: () => storedBytes,
		totalBytes: () => totalSeenBytes,
	};
}

function sliceUtf8Tail(raw: Buffer, maxBytes: number): string {
	if (maxBytes <= 0 || raw.length === 0) return "";
	let start = raw.length <= maxBytes ? 0 : raw.length - maxBytes;
	while (start < raw.length && ((raw[start] ?? 0) & 0xc0) === 0x80) {
		start += 1;
	}
	const decoded = raw.subarray(start).toString("utf8");
	if (Buffer.byteLength(decoded, "utf8") <= maxBytes) {
		return decoded;
	}
	// Invalid UTF-8 bytes can expand to 3-byte U+FFFD replacement chars; trim from left.
	const codepoints = Array.from(decoded);
	let byteLen = 0;
	let keepFrom = codepoints.length;
	for (let i = codepoints.length - 1; i >= 0; i -= 1) {
		const cp = codepoints[i] ?? "";
		const cpBytes = Buffer.byteLength(cp, "utf8");
		if (byteLen + cpBytes > maxBytes) break;
		byteLen += cpBytes;
		keepFrom = i;
	}
	return codepoints.slice(keepFrom).join("");
}

export function extractCodemodeTimeoutMs(code: string): number | undefined {
	const newlineIdx = code.indexOf("\n");
	const firstLine = newlineIdx === -1 ? code : code.slice(0, newlineIdx);
	const optMatch = /^\s*\/\/\s*@options:\s*(\{.*\})\s*$/.exec(firstLine);
	if (!optMatch?.[1]) return undefined;
	try {
		const parsed: unknown = JSON.parse(optMatch[1]);
		if (!isPlainRecord(parsed)) return undefined;
		const rawTimeout = parsed.timeout_ms;
		if (
			typeof rawTimeout === "number" &&
			Number.isFinite(rawTimeout) &&
			rawTimeout > 0
		) {
			return Math.trunc(rawTimeout);
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export function patchCodemodeOptions(
	code: string,
	maxTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
): string {
	const cap = Math.max(1, Math.trunc(maxTimeoutMs));
	const newlineIdx = code.indexOf("\n");
	const firstLine = newlineIdx === -1 ? code : code.slice(0, newlineIdx);
	const rest = newlineIdx === -1 ? "" : code.slice(newlineIdx + 1);
	const hasOptPrefix = /^\s*\/\/\s*@options:/.test(firstLine);
	const optMatch = /^\s*\/\/\s*@options:\s*(\{.*\})\s*$/.exec(firstLine);

	if (hasOptPrefix && !optMatch) {
		return code;
	}

	if (optMatch?.[1]) {
		try {
			const parsed: unknown = JSON.parse(optMatch[1]);
			if (isPlainRecord(parsed)) {
				const rawTimeout = parsed.timeout_ms;
				const nextTimeout =
					typeof rawTimeout === "number" &&
					Number.isFinite(rawTimeout) &&
					rawTimeout > 0
						? Math.min(Math.trunc(rawTimeout), cap)
						: cap;
				const merged: Record<string, unknown> = {
					...parsed,
					timeout_ms: nextTimeout,
				};
				const header = `// @options: ${JSON.stringify(merged)}`;
				return newlineIdx === -1 ? header : `${header}\n${rest}`;
			}
		} catch {
			// Leave malformed @options line untouched so runtime reports it.
			return code;
		}
	}

	const header = `// @options: ${JSON.stringify({ timeout_ms: cap })}`;
	return code.length === 0 ? header : `${header}\n${code}`;
}

export function formatTimeoutReceipt(opts: {
	readonly elapsedMs: number;
	readonly rawOutput: Buffer;
	readonly tailOutput?: Buffer;
	readonly totalBytes?: number;
	readonly capturedBytes?: number;
	readonly reason?: TerminationReason;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly turnIndex?: number;
	readonly callId?: string;
	readonly tailMaxBytes?: number;
}): ProgramTimeoutReceipt {
	const tailMax = opts.tailMaxBytes ?? PROGRAM_TIMEOUT_TAIL_BYTES;
	const tailSource = opts.tailOutput ?? opts.rawOutput;
	const tail = sliceUtf8Tail(tailSource, tailMax);
	const totalBytes = opts.totalBytes ?? opts.rawOutput.length;
	const capturedBytes = opts.capturedBytes ?? opts.rawOutput.length;
	const truncatedHeadBytes = Math.max(0, totalBytes - capturedBytes);
	let ptr: string | null = null;

	if (totalBytes > tailMax && opts.rawOutput.length > 0) {
		const effectiveSpillDir = opts.spillDir?.trim() || getDefaultSpillDir();
		const baseCallId = opts.callId ?? `bash_${Date.now()}`;
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const suffix = `${process.pid.toString(36)}${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
			const paths = resolveSpillPaths({
				spillDir: effectiveSpillDir,
				...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
				...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
				...(opts.flat !== undefined ? { flat: opts.flat } : {}),
				uniqueSuffix: suffix,
				turnIndex: opts.turnIndex ?? 0,
				callId: baseCallId,
			});
			if (!paths.hostPath) break;
			try {
				atomicSpillBytes(paths.hostPath, opts.rawOutput, { exclusive: true });
				ptr = paths.displayPtr;
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				ptr = null;
				if (code !== "EEXIST") {
					break;
				}
			}
		}
	}

	return {
		domain: "program",
		timed_out: true,
		exit_code: 124,
		reason: opts.reason ?? "hard_cap",
		elapsed_ms: Math.max(0, Math.round(opts.elapsedMs)),
		tail,
		ptr,
		output_truncated: truncatedHeadBytes > 0,
		captured_bytes: capturedBytes,
		total_bytes: totalBytes,
		truncated_head_bytes: truncatedHeadBytes,
	};
}

function truncateUtf8PrefixLocal(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let end = maxBytes;
	while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
		end -= 1;
	}
	return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8SuffixLocal(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let start = buf.length - maxBytes;
	while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
		start += 1;
	}
	return buf.subarray(start).toString("utf8");
}

function sliceUtf8HeadTailLocal(
	text: string,
	maxBytes: number,
	separator = "\n...\n",
	headFraction = 0.55,
): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	const sepBuf = Buffer.from(separator, "utf8");
	if (sepBuf.length >= maxBytes) {
		return truncateUtf8PrefixLocal(buf, maxBytes);
	}
	const avail = maxBytes - sepBuf.length;
	const headBudget = Math.floor(avail * headFraction);
	const tailBudget = avail - headBudget;
	const head = truncateUtf8PrefixLocal(buf, headBudget);
	const tail = truncateUtf8SuffixLocal(buf, tailBudget);
	const combined = `${head}${separator}${tail}`;
	if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
		return combined;
	}
	return truncateUtf8PrefixLocal(Buffer.from(combined, "utf8"), maxBytes);
}

export function detectCodemodeTimeoutText(
	combinedText: string,
	opts?: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly fullOutputPath?: string;
	},
): {
	readonly timedOut: boolean;
	readonly timeoutMs?: number;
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

	const classifyAuthoritativeError = (
		text: string,
	): {
		readonly decided: boolean;
		readonly timedOut: boolean;
		readonly timeoutMs?: number;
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
			return {
				decided: true,
				timedOut: true,
				...(timeoutMs !== undefined ? { timeoutMs } : {}),
			};
		}
		return { decided: true, timedOut: false };
	};

	const matchStandaloneTimeoutLine = (
		text: string,
	): { readonly matched: boolean; readonly timeoutMs?: number } => {
		const m = /(?:^|\n)(Script timed out(?::|\b)[^\n]*)/.exec(text);
		if (!m?.[1]) return { matched: false };
		const timeoutMs = extractMs(m[1]) ?? extractMs(text);
		return {
			matched: true,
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
			fromSpill: false,
		};
	}

	return { timedOut: false, fromSpill: false };
}

export interface CodemodeSummaryOptions {
	readonly maxBytes?: number;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly turnIndex?: number;
	readonly callId?: string;
	readonly includeTimeoutNote?: boolean;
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
	return completed.length > 0 ? completed : null;
}

function measureInlineCodemodeSummary(
	details: unknown,
	scriptTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
	includeTimeoutNote?: boolean,
): string | null {
	const completed = buildCompactCallList(details);
	if (!completed) return null;
	const timeoutVal = Math.max(1, Math.trunc(scriptTimeoutMs));
	return JSON.stringify({
		domain: "program",
		timed_out: true,
		script_timeout_ms: timeoutVal,
		...(includeTimeoutNote ? { timeout_note: "Script timed out" } : {}),
		completed_calls: completed,
	});
}

function formatCodemodeSummaryInternal(
	details: unknown,
	scriptTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
	opts?: CodemodeSummaryOptions,
): {
	readonly summary: string;
	readonly writtenCallsHostPath: string | null;
} | null {
	const completed = buildCompactCallList(details);
	if (!completed || !isPlainRecord(details) || !Array.isArray(details.calls)) {
		return null;
	}

	const timeoutVal = Math.max(1, Math.trunc(scriptTimeoutMs));
	const basePayload = {
		domain: "program" as const,
		timed_out: true as const,
		script_timeout_ms: timeoutVal,
		...(opts?.includeTimeoutNote ? { timeout_note: "Script timed out" } : {}),
	};
	const fullJson = JSON.stringify({
		...basePayload,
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
	const baseCallId = `${opts?.callId ?? `codemode_${Date.now()}`}_calls`;
	for (let attempt = 0; attempt < 4; attempt += 1) {
		const suffix = `${process.pid.toString(36)}${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
		const paths = resolveSpillPaths({
			spillDir: effectiveSpillDir,
			...(opts?.displayDir ? { displayDir: opts.displayDir } : {}),
			...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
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
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			callsPtr = null;
			callsHostPath = null;
			if (code !== "EEXIST") break;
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
		return JSON.stringify({
			...basePayload,
			total_calls: completed.length,
			omitted_calls: completed.length - subset.length,
			...(ptrValue ? { calls_ptr: ptrValue } : {}),
			completed_calls: subset,
		});
	};

	const zeroWithPtr = buildBounded(0, callsPtr);
	if (Buffer.byteLength(zeroWithPtr, "utf8") > maxBytes) {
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
				script_timeout_ms: timeoutVal,
				total_calls: completed.length,
				omitted_calls: completed.length,
				completed_calls: [],
			}),
			JSON.stringify({
				domain: "program",
				timed_out: true,
				script_timeout_ms: timeoutVal,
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
	scriptTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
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
	readonly turnIndex?: number;
	readonly callId?: string;
	readonly cmdSig?: string;
	readonly includeTimeoutNote?: boolean;
}): {
	readonly content: readonly Record<string, unknown>[];
	readonly summary: string;
	readonly bodyText: string;
} | null {
	const windowCap = Math.max(256, Math.trunc(opts.windowBudgetBytes));
	const textParts: string[] = [];
	for (const part of opts.content) {
		if (part.type === "text" && typeof part.text === "string") {
			textParts.push(part.text);
		}
	}
	const joinedExisting = textParts.join("\n");
	const existingTextBytes = Buffer.byteLength(joinedExisting, "utf8");
	const joinSepBytes = Math.max(1, textParts.length);
	const freeBytes = windowCap - existingTextBytes - joinSepBytes;

	const summaryBaseOpts: CodemodeSummaryOptions = {
		...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts.turnIndex !== undefined ? { turnIndex: opts.turnIndex } : {}),
		...(opts.callId ? { callId: opts.callId } : {}),
		...(opts.includeTimeoutNote ? { includeTimeoutNote: true } : {}),
	};

	// Zero-I/O check: if the complete unspilled summary fits inside freeBytes, append directly.
	if (freeBytes >= 82) {
		const inlineFull = measureInlineCodemodeSummary(
			opts.details,
			opts.scriptTimeoutMs,
			opts.includeTimeoutNote,
		);
		if (
			inlineFull !== null &&
			Buffer.byteLength(inlineFull, "utf8") <=
				Math.min(MAX_CODEMODE_SUMMARY_BYTES, freeBytes)
		) {
			return {
				content: [
					...opts.content.map((p) => ({ ...p })),
					{ type: "text", text: inlineFull },
				],
				summary: inlineFull,
				bodyText: joinedExisting,
			};
		}
	}

	const targetReserve = Math.min(
		MAX_CODEMODE_SUMMARY_BYTES,
		Math.min(2_048, Math.max(384, Math.floor(windowCap * 0.35))),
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
				...opts.content.map((p) => ({ ...p })),
				{ type: "text", text: builtSummary.summary },
			],
			summary: builtSummary.summary,
			bodyText: joinedExisting,
		};
	}

	// Co-budget path: build bounded summary first, then shrink/spill body text into remaining windowCap.
	const summaryMax = Math.min(
		MAX_CODEMODE_SUMMARY_BYTES,
		targetReserve,
		Math.max(128, Math.floor(windowCap * 0.5)),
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
	const bodyBudget = windowCap - summaryBytes - 1;
	if (bodyBudget <= 0) {
		removeSpillFile(writtenCallsHostPath);
		return null;
	}
	if (existingTextBytes <= bodyBudget && textParts.length <= 1) {
		return {
			content: [
				...opts.content.map((p) => ({ ...p })),
				{ type: "text", text: summary },
			],
			summary,
			bodyText: joinedExisting,
		};
	}

	const sepLen = Buffer.byteLength(SLICE_SEP_LOCAL, "utf8");
	const firstLine = joinedExisting.split("\n", 1)[0] ?? "";

	// Case 1: Body was already spilled to disk as a CtxPtrRecord by ctx_snr_plugin;
	// keep the lossless pointer intact and trim only the inline slice digest.
	if (textParts.length === 1 && firstLine.includes(CTX_PTR_MARKER)) {
		try {
			const parsed: unknown = JSON.parse(firstLine);
			if (isPlainRecord(parsed) && typeof parsed.ptr === "string") {
				const rec = parsed as unknown as CtxPtrRecord;
				const fitted =
					fitCtxPtrHeader(rec, Math.max(256, bodyBudget - sepLen - 64)) ??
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
							: `${fitted.headerLine}${SLICE_SEP_LOCAL}${sliceUtf8HeadTailLocal(sliceBody, rem, "\n...\n", 0.55)}`;
					return {
						content: replaceTextBlocksPreservingOrder(
							opts.content,
							nextBody,
							summary,
						),
						summary,
						bodyText: nextBody,
					};
				}
			}
		} catch {
			// Fall through to fresh spill below.
		}
	}

	// Case 2: Body was not yet spilled (e.g. 4,088 B <= 4,096 B before summary was added);
	// persist full raw body to disk as a valid CtxPtrRecord before trimming inline text.
	const rawBuf = Buffer.from(joinedExisting, "utf8");
	const gzRatio =
		rawBuf.length === 0
			? 1
			: Number(
					Math.min(
						1,
						Math.max(
							0.0001,
							deflateSync(rawBuf, { level: 6 }).length / rawBuf.length,
						),
					).toFixed(4),
				);
	const nonEmptyLines = joinedExisting
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	const uniqRatio =
		nonEmptyLines.length === 0
			? 1
			: Number((new Set(nonEmptyLines).size / nonEmptyLines.length).toFixed(4));
	const entropy = Number(
		Math.min(1, Math.max(0.05, gzRatio ** 0.6 * uniqRatio ** 0.4)).toFixed(4),
	);
	const effectiveSpillDir = opts.spillDir?.trim() || getDefaultSpillDir();
	const built = buildCtxPtrRecord({
		rawData: rawBuf,
		turnIndex: opts.turnIndex ?? 0,
		callId: `${opts.callId ?? "codemode"}_body`,
		spillDir: effectiveSpillDir,
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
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
		// Fail closed: never discard unspilled tool text if disk persistence failed.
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
						...opts.content.map((p) => ({ ...p })),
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
		fitCtxPtrHeader(built.record, Math.max(256, bodyBudget - sepLen - 64)) ??
		fitCtxPtrHeader(built.record, bodyBudget);
	if (!fitted) {
		removeSpillFile(built.writtenHostPath);
		removeSpillFile(writtenCallsHostPath);
		return null;
	}
	const headerBytes = Buffer.byteLength(fitted.headerLine, "utf8");
	const rem = bodyBudget - headerBytes - sepLen;
	const omitBanner = `\n...[spilled ${rawBuf.length}B -> ${fitted.record.ptr}]...\n`;
	let digest =
		rem <= 0
			? ""
			: sliceUtf8HeadTailLocal(joinedExisting, rem, omitBanner, 0.45);
	if (rem > 0 && Buffer.byteLength(digest, "utf8") > rem) {
		digest = sliceUtf8HeadTailLocal(digest, rem, "\n...\n", 0.45);
	}
	const nextBody =
		rem <= 0
			? fitted.headerLine
			: `${fitted.headerLine}${SLICE_SEP_LOCAL}${digest}`;
	return {
		content: replaceTextBlocksPreservingOrder(opts.content, nextBody, summary),
		summary,
		bodyText: nextBody,
	};
}

export function stepWatchdogTick(ctx: {
	readonly command: string;
	readonly stream: HazardStreamState;
	readonly nowMs: number;
	readonly previousPhase: LivenessPhase;
	readonly strictness?: number;
	readonly hardCaps?: HardCaps;
	readonly familyQuantiles?: ReadonlyMap<string, number>;
	readonly policyOverride?: Partial<FailFastPolicy>;
	readonly onPhaseChange?: (event: LivenessEvent) => void;
}): SurvivalEvaluation {
	const ev = evaluateSurvivalState({
		command: ctx.command,
		stream: ctx.stream,
		nowMs: ctx.nowMs,
		...(ctx.strictness !== undefined ? { strictness: ctx.strictness } : {}),
		...(ctx.hardCaps !== undefined ? { hardCaps: ctx.hardCaps } : {}),
		...(ctx.familyQuantiles !== undefined
			? { familyQuantiles: ctx.familyQuantiles }
			: {}),
		...(ctx.policyOverride !== undefined
			? { policyOverride: ctx.policyOverride }
			: {}),
	});
	if (ev.phase !== ctx.previousPhase && ctx.onPhaseChange) {
		ctx.onPhaseChange({
			command: ctx.command,
			phase: ev.phase,
			previousPhase: ctx.previousPhase,
			reason: ev.reason,
			liveness: ev.liveness,
			phiIdle: ev.phiIdle,
			hWall: ev.hWall,
			tSilentMs: ev.tSilentMs,
			elapsedMs: ev.elapsedMs,
			family: ev.family,
		});
	}
	return ev;
}

export function wrapBashOperations(
	baseOps: BashOperationsLike,
	opts: WatchdogWrapOptions = {},
): BashOperationsLike {
	const familyQuantiles = opts.familyQuantiles ?? new Map<string, number>();
	const nowFn = opts.now ?? (() => Date.now());
	const tickIntervalMs = Math.max(
		10,
		opts.tickIntervalMs ?? DEFAULT_WATCHDOG_TICK_MS,
	);
	const maxCaptureBytes = opts.maxCaptureBytes ?? MAX_WATCHDOG_CAPTURE_BYTES;
	const tailMaxBytes = opts.tailMaxBytes ?? PROGRAM_TIMEOUT_TAIL_BYTES;

	return {
		exec: async (command, cwd, execOptions) => {
			if (execOptions.signal?.aborted) {
				throw new Error("aborted");
			}

			const liveCfg = opts.getConfig?.();
			const strictness = liveCfg?.strictness ?? opts.strictness ?? 0.3;
			const hardCaps = liveCfg?.hardCaps ?? opts.hardCaps ?? {};
			const spillDir = liveCfg?.spillDir ?? opts.spillDir;
			const displayDir = liveCfg?.displayDir ?? opts.displayDir;
			const sessionId =
				opts.getSessionId?.() ?? liveCfg?.sessionId ?? opts.sessionId;

			let effectiveTimeout: number | undefined;
			if (execOptions.timeout !== undefined) {
				// Preserve explicit caller timeout verbatim: fractional seconds stay exact,
				// and invalid values (<= 0, NaN, Infinity) pass through to host validation.
				effectiveTimeout = execOptions.timeout;
				if (
					hardCaps.maxBashSec !== undefined &&
					Number.isFinite(effectiveTimeout) &&
					effectiveTimeout > 0
				) {
					effectiveTimeout = Math.min(effectiveTimeout, hardCaps.maxBashSec);
				}
			} else {
				effectiveTimeout = hardCaps.defaultBashSec;
				if (hardCaps.maxBashSec !== undefined) {
					effectiveTimeout =
						effectiveTimeout !== undefined
							? Math.min(effectiveTimeout, hardCaps.maxBashSec)
							: hardCaps.maxBashSec;
				}
			}

			const startedAtMs = nowFn();
			let stream = createHazardStreamState(startedAtMs);
			let currentPhase: LivenessPhase = "ok";
			let watchdogTerminated = false;
			let terminationReason: TerminationReason = "none";
			let callerAborted = false;

			const internalAbort = new AbortController();
			const onCallerAbort = (): void => {
				callerAborted = true;
				internalAbort.abort();
			};
			execOptions.signal?.addEventListener("abort", onCallerAbort, {
				once: true,
			});

			const captureRing = createRollingTailBuffer(maxCaptureBytes);
			const tailRing = createRollingTailBuffer(tailMaxBytes);
			const wrappedOnData = (chunk: Buffer): void => {
				stream = recordChunkInterval(stream, nowFn());
				if (currentPhase === "warn") {
					currentPhase = "ok";
					opts.onLiveness?.(null);
				}
				captureRing.push(chunk);
				tailRing.push(chunk);
				execOptions.onData(chunk);
			};

			const evaluateAndAct = (): void => {
				if (watchdogTerminated || callerAborted) return;
				const ev = stepWatchdogTick({
					command,
					stream,
					nowMs: nowFn(),
					previousPhase: currentPhase,
					strictness,
					hardCaps,
					familyQuantiles,
					...(opts.policyOverride !== undefined
						? { policyOverride: opts.policyOverride }
						: {}),
					onPhaseChange: (event) => {
						if (event.phase === "ok") {
							opts.onLiveness?.(null);
						} else {
							opts.onLiveness?.(event);
						}
					},
				});
				currentPhase = ev.phase;
				if (ev.phase === "terminate") {
					watchdogTerminated = true;
					terminationReason = ev.reason;
					internalAbort.abort();
				}
			};

			const timer = setInterval(evaluateAndAct, tickIntervalMs);
			timer.unref?.();

			const emitReceipt = (): { readonly exitCode: 124 } => {
				const rawOutput = captureRing.toBuffer();
				const tailOutput = tailRing.toBuffer();
				const receipt = formatTimeoutReceipt({
					elapsedMs: nowFn() - startedAtMs,
					rawOutput,
					tailOutput,
					capturedBytes: captureRing.capturedBytes(),
					totalBytes: captureRing.totalBytes(),
					reason: terminationReason === "none" ? "hard_cap" : terminationReason,
					...(spillDir ? { spillDir } : {}),
					...(displayDir ? { displayDir } : {}),
					...(sessionId ? { sessionId } : {}),
					...(opts.flat !== undefined ? { flat: opts.flat } : {}),
					turnIndex: opts.getTurnIndex?.() ?? 0,
					callId: `bash_${Math.round(startedAtMs)}`,
					tailMaxBytes,
				});
				execOptions.onData(
					Buffer.from(`\n${JSON.stringify(receipt)}\n`, "utf8"),
				);
				return { exitCode: 124 };
			};

			try {
				const result = await baseOps.exec(command, cwd, {
					onData: wrappedOnData,
					signal: internalAbort.signal,
					...(effectiveTimeout !== undefined
						? { timeout: effectiveTimeout }
						: {}),
					...(execOptions.env !== undefined ? { env: execOptions.env } : {}),
				});

				if (callerAborted) {
					throw new Error("aborted");
				}
				if (
					watchdogTerminated ||
					(opts.treatExitCode124AsTimeout === true && result.exitCode === 124)
				) {
					return emitReceipt();
				}

				const elapsedSec = Math.max(0.1, (nowFn() - startedAtMs) / 1000);
				if (result.exitCode === 0 && elapsedSec >= 5) {
					const { family, baseQuantileSec } = classifyCommandFamily(command);
					updateFamilyQuantile(
						familyQuantiles,
						family,
						elapsedSec,
						baseQuantileSec,
					);
				}
				return result;
			} catch (err) {
				if (callerAborted) {
					throw err;
				}
				if (
					watchdogTerminated ||
					(err instanceof Error && err.message.startsWith("timeout:"))
				) {
					if (terminationReason === "none") {
						terminationReason = "hard_cap";
					}
					return emitReceipt();
				}
				throw err;
			} finally {
				clearInterval(timer);
				execOptions.signal?.removeEventListener("abort", onCallerAbort);
				if (currentPhase !== "ok") {
					opts.onLiveness?.(null);
				}
			}
		},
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
