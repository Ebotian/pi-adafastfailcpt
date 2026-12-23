// L2: Streaming BashOperations decorator with fixed-capacity circular byte buffer,
// single-settlement terminal state machine, and graduated survival termination.
// Module deps: mod.spill, mod.hazard ONLY.

import { randomBytes } from "node:crypto";
import {
	atomicSpillBytes,
	enforceSessionQuota,
	getDefaultSpillDir,
	resolveSpillPaths,
} from "../core/spill.ts";
import {
	type CommandFamilyProfile,
	classifyCommandFamily,
	computePhiSuspicion,
	computeWallHazard,
	createHazardStreamState,
	evaluateSurvivalState,
	type FailFastPolicy,
	type HardCaps,
	type HazardStreamState,
	type LivenessPhase,
	MAX_COMMAND_FAMILIES,
	RING_CAPACITY,
	recordChunkInterval,
	type SurvivalEvaluation,
	type TerminationReason,
	updateFamilyQuantile,
} from "../estimators/hazard.ts";

export {
	type CommandFamilyProfile,
	classifyCommandFamily,
	computePhiSuspicion,
	computeWallHazard,
	createHazardStreamState,
	evaluateSurvivalState,
	type FailFastPolicy,
	type HardCaps,
	type HazardStreamState,
	type LivenessPhase,
	MAX_COMMAND_FAMILIES,
	RING_CAPACITY,
	recordChunkInterval,
	type SurvivalEvaluation,
	type TerminationReason,
	updateFamilyQuantile,
};

export const PROGRAM_TIMEOUT_TAIL_BYTES = 2_048;
export const MAX_WATCHDOG_CAPTURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WATCHDOG_TICK_MS = 250;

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
		readonly flat?: boolean;
	};
	readonly tickIntervalMs?: number;
	readonly tailMaxBytes?: number;
	readonly maxCaptureBytes?: number;
	readonly now?: () => number;
	readonly familyQuantiles?: Map<string, number>;
	readonly onLiveness?: (event: LivenessEvent | null) => void;
	readonly policyOverride?: Partial<FailFastPolicy>;
}

interface RollingTailBuffer {
	push: (chunk: Buffer) => void;
	toBuffer: () => Buffer;
	capturedBytes: () => number;
	totalBytes: () => number;
}

/**
 * Fixed-capacity circular byte buffer: O(1) memory overhead even under
 * millions of 1-byte chunks (never allocates chunk arrays or shifts).
 */
function createRollingTailBuffer(maxBytes: number): RollingTailBuffer {
	const cap = Math.max(0, Math.trunc(maxBytes));
	let ring: Buffer | null = null;
	let writePos = 0;
	let storedBytes = 0;
	let totalSeenBytes = 0;

	return {
		push: (chunk: Buffer) => {
			if (chunk.length === 0) return;
			totalSeenBytes += chunk.length;
			if (cap === 0) return;
			if (!ring) {
				ring = Buffer.allocUnsafe(cap);
			}
			if (chunk.length >= cap) {
				chunk.copy(ring, 0, chunk.length - cap, chunk.length);
				writePos = 0;
				storedBytes = cap;
				return;
			}
			const firstLen = Math.min(chunk.length, cap - writePos);
			chunk.copy(ring, writePos, 0, firstLen);
			if (firstLen < chunk.length) {
				chunk.copy(ring, 0, firstLen, chunk.length);
			}
			writePos = (writePos + chunk.length) % cap;
			storedBytes = Math.min(cap, storedBytes + chunk.length);
		},
		toBuffer: () => {
			if (!ring || storedBytes === 0) return Buffer.alloc(0);
			const out = Buffer.allocUnsafe(storedBytes);
			if (storedBytes < cap) {
				ring.copy(out, 0, 0, storedBytes);
				return out;
			}
			const tailLen = cap - writePos;
			ring.copy(out, 0, writePos, cap);
			if (writePos > 0) {
				ring.copy(out, tailLen, 0, writePos);
			}
			return out;
		},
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
		const quota = enforceSessionQuota({
			spillDir: effectiveSpillDir,
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			...(opts.flat !== undefined ? { flat: opts.flat } : {}),
			bytes: opts.rawOutput.length,
			action: "reserve",
		});
		if (quota.allowed) {
			let committed = false;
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
					committed = true;
					enforceSessionQuota({
						spillDir: effectiveSpillDir,
						...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
						...(opts.flat !== undefined ? { flat: opts.flat } : {}),
						bytes: opts.rawOutput.length,
						action: "commit",
					});
					break;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					ptr = null;
					if (code !== "EEXIST") {
						break;
					}
				}
			}
			if (!committed) {
				enforceSessionQuota({
					spillDir: effectiveSpillDir,
					...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
					...(opts.flat !== undefined ? { flat: opts.flat } : {}),
					bytes: opts.rawOutput.length,
					action: "release",
				});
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
	const nowFn = opts.now ?? (() => performance.now());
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
			const flat = liveCfg?.flat ?? opts.flat;
			const sessionId =
				opts.getSessionId?.() ?? liveCfg?.sessionId ?? opts.sessionId;

			let effectiveTimeout: number | undefined;
			if (execOptions.timeout !== undefined) {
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
			const term: {
				state:
					| "none"
					| "completed"
					| "caller_abort"
					| "watchdog_timeout"
					| "backend_timeout"
					| "error";
			} = { state: "none" };
			let terminationReason: TerminationReason = "none";
			let receiptEmitted = false;

			const internalAbort = new AbortController();
			const settleOnce = (
				next:
					| "completed"
					| "caller_abort"
					| "watchdog_timeout"
					| "backend_timeout"
					| "error",
				reason?: TerminationReason,
			): boolean => {
				if (term.state !== "none") return false;
				term.state = next;
				if (reason !== undefined && reason !== "none") {
					terminationReason = reason;
				}
				return true;
			};

			const onCallerAbort = (): void => {
				if (settleOnce("caller_abort")) {
					internalAbort.abort();
				}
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
					try {
						opts.onLiveness?.(null);
					} catch {
						// UI callback errors must never affect process execution.
					}
				}
				captureRing.push(chunk);
				tailRing.push(chunk);
				execOptions.onData(chunk);
			};

			const evaluateAndAct = (): void => {
				if (term.state !== "none") return;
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
						try {
							if (event.phase === "ok") {
								opts.onLiveness?.(null);
							} else {
								opts.onLiveness?.(event);
							}
						} catch {
							// Isolate UI errors from watchdog termination.
						}
					},
				});
				currentPhase = ev.phase;
				if (ev.phase === "terminate") {
					if (settleOnce("watchdog_timeout", ev.reason)) {
						internalAbort.abort();
					}
				}
			};

			const timer = setInterval(evaluateAndAct, tickIntervalMs);
			timer.unref?.();

			const emitReceipt = (): { readonly exitCode: 124 } => {
				if (receiptEmitted) return { exitCode: 124 };
				receiptEmitted = true;
				const rawOutput = captureRing.toBuffer();
				const tailOutput = tailRing.toBuffer();
				const receipt = formatTimeoutReceipt({
					elapsedMs: Math.max(0, nowFn() - startedAtMs),
					rawOutput,
					tailOutput,
					capturedBytes: captureRing.capturedBytes(),
					totalBytes: captureRing.totalBytes(),
					reason: terminationReason === "none" ? "hard_cap" : terminationReason,
					...(spillDir ? { spillDir } : {}),
					...(displayDir ? { displayDir } : {}),
					...(sessionId ? { sessionId } : {}),
					...(flat !== undefined ? { flat } : {}),
					turnIndex: opts.getTurnIndex?.() ?? 0,
					callId: `bash_${Math.round(Date.now())}`,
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

				if (term.state === "caller_abort") {
					throw new Error("aborted");
				}
				if (term.state === "watchdog_timeout") {
					return emitReceipt();
				}
				if (
					opts.treatExitCode124AsTimeout === true &&
					result.exitCode === 124
				) {
					settleOnce("backend_timeout", "hard_cap");
					return emitReceipt();
				}

				settleOnce("completed");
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
				if (term.state === "caller_abort") {
					throw err;
				}
				if (term.state === "watchdog_timeout") {
					return emitReceipt();
				}
				if (err instanceof Error && err.message.startsWith("timeout:")) {
					settleOnce("backend_timeout", "hard_cap");
					return emitReceipt();
				}
				settleOnce("error");
				throw err;
			} finally {
				clearInterval(timer);
				execOptions.signal?.removeEventListener("abort", onCallerAbort);
				if (currentPhase !== "ok") {
					try {
						opts.onLiveness?.(null);
					} catch {
						// Ignore UI errors during cleanup.
					}
				}
			}
		},
	};
}
