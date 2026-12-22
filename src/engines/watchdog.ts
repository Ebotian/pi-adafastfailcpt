// L2: Streaming BashOperations decorator with graduated survival termination,
// structured receipts, and codemode deadline guard.
// Module deps: mod.spill, mod.hazard ONLY (NO import from mod.config or mod.entropy!).

import {
	atomicSpillBytes,
	getDefaultSpillDir,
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
	readonly flat?: boolean;
	readonly getTurnIndex?: () => number;
	readonly getConfig?: () => {
		readonly strictness?: number;
		readonly hardCaps?: HardCaps;
		readonly spillDir?: string;
		readonly displayDir?: string;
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

function sliceUtf8Tail(raw: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (raw.length <= maxBytes) return raw.toString("utf8");
	let start = raw.length - maxBytes;
	while (start < raw.length && ((raw[start] ?? 0) & 0xc0) === 0x80) {
		start += 1;
	}
	return raw.subarray(start).toString("utf8");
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
	const tail = sliceUtf8Tail(opts.rawOutput, tailMax);
	let ptr: string | null = null;

	if (opts.rawOutput.length > tailMax) {
		const effectiveSpillDir = opts.spillDir?.trim() || getDefaultSpillDir();
		const paths = resolveSpillPaths({
			spillDir: effectiveSpillDir,
			...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
			...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
			...(opts.flat !== undefined ? { flat: opts.flat } : {}),
			turnIndex: opts.turnIndex ?? 0,
			callId: opts.callId ?? `bash_${Date.now()}`,
		});
		if (paths.hostPath) {
			try {
				atomicSpillBytes(paths.hostPath, opts.rawOutput);
				ptr = paths.displayPtr;
			} catch {
				ptr = null;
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
	};
}

export function formatCodemodeSummary(
	details: unknown,
	scriptTimeoutMs: number = DEFAULT_CODEMODE_TIMEOUT_MS,
): string | null {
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
	if (completed.length === 0) return null;
	return JSON.stringify({
		domain: "program",
		timed_out: true,
		script_timeout_ms: Math.max(1, Math.trunc(scriptTimeoutMs)),
		completed_calls: completed,
	});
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

			// Respect explicit per-call timeout or optional hardCaps.defaultBashSec / maxBashSec.
			let effectiveTimeout = execOptions.timeout;
			if (hardCaps.maxBashSec !== undefined) {
				const requested =
					effectiveTimeout !== undefined &&
					Number.isFinite(effectiveTimeout) &&
					effectiveTimeout > 0
						? effectiveTimeout
						: (hardCaps.defaultBashSec ?? hardCaps.maxBashSec);
				effectiveTimeout = Math.min(
					Math.max(1, Math.trunc(requested)),
					Math.max(1, Math.trunc(hardCaps.maxBashSec)),
				);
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

			const capturedChunks: Buffer[] = [];
			let capturedBytes = 0;
			const wrappedOnData = (chunk: Buffer): void => {
				stream = recordChunkInterval(stream, nowFn());
				if (currentPhase === "warn") {
					currentPhase = "ok";
					opts.onLiveness?.(null);
				}
				if (capturedBytes < maxCaptureBytes) {
					const remaining = maxCaptureBytes - capturedBytes;
					const slice =
						chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
					capturedChunks.push(slice);
					capturedBytes += slice.length;
				}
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
				const rawOutput = Buffer.concat(capturedChunks);
				const receipt = formatTimeoutReceipt({
					elapsedMs: nowFn() - startedAtMs,
					rawOutput,
					reason: terminationReason === "none" ? "hard_cap" : terminationReason,
					...(spillDir ? { spillDir } : {}),
					...(displayDir ? { displayDir } : {}),
					...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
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
				if (watchdogTerminated || result.exitCode === 124) {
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
		) => {
			if (!isError || !combinedText.includes("Script timed out")) {
				return null;
			}
			return formatCodemodeSummary(details, maxTimeoutMs);
		},
	};
}
