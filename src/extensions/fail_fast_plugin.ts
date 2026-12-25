// L3: Standalone Pi ExtensionAPI plugin decorating local bash execution with
// streaming survival watchdog, codemode deadline guard, and non-blocking UI status.
// Module deps: mod.config, mod.watchdog ONLY.

import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
	B_CAP,
	B_MIN,
	clampUnit,
	type HardCaps,
	loadUserPluginConfig,
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
	sigmoid,
} from "../core/config.ts";
import {
	type BashOperationsLike,
	type LivenessEvent,
	wrapBashOperations,
} from "../engines/process.ts";
import {
	detectCodemodeTimeoutText,
	extractCodemodeTimeoutMs,
	fitContentAndCodemodeSummary,
	guardCodemodeCall,
} from "../engines/watchdog.ts";

export interface PiUiLike {
	readonly setStatus?: (key: string, text: string | undefined) => void;
}

export interface PiFailFastContextLike {
	readonly cwd?: string;
	readonly hasUI?: boolean;
	readonly mode?: string;
	readonly model?: ModelMetadataLike;
	readonly getContextUsage?: () =>
		| {
				readonly tokens: number | null;
				readonly contextWindow: number;
				readonly percent: number | null;
		  }
		| undefined;
	readonly sessionManager?: {
		readonly getSessionId?: () => string | undefined;
	};
	readonly ui?: PiUiLike;
}

export interface PiFailFastApiLike {
	on: (
		event: string,
		handler: (event: unknown, ctx: PiFailFastContextLike) => unknown,
	) => unknown;
	registerFlag: (
		name: string,
		options: {
			readonly description?: string;
			readonly type: "boolean" | "string";
			readonly default?: boolean | string;
		},
	) => void;
	getFlag: (name: string) => boolean | string | undefined;
	registerTool: (tool: unknown) => void;
	appendEntry?: (customType: string, data?: unknown) => void;
	getSettings?: () => {
		readonly shellPath?: string;
		readonly shellCommandPrefix?: string;
		readonly [key: string]: unknown;
	};
}

export interface PiCodingAgentBashExports {
	readonly createLocalBashOperations: (options?: {
		readonly shellPath?: string;
	}) => BashOperationsLike;
	readonly createBashToolDefinition: (
		cwd: string,
		options?: {
			readonly operations?: BashOperationsLike;
			readonly commandPrefix?: string;
			readonly shellPath?: string;
			readonly spawnHook?: (ctx: {
				command: string;
				cwd: string;
				env: NodeJS.ProcessEnv;
			}) => {
				command: string;
				cwd: string;
				env: NodeJS.ProcessEnv;
			};
		},
	) => unknown;
}

export interface FailFastPluginOptions extends RuntimeConfigInput {
	readonly piCodingAgent?: PiCodingAgentBashExports;
	readonly cwd?: string;
	readonly tickIntervalMs?: number;
	readonly shellPath?: string;
	readonly commandPrefix?: string;
}

const STATUS_KEY = "pi-adafastfailcpt:liveness";

function parsePositiveNumberFlag(
	raw: boolean | string | undefined,
): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	const n = Number(trimmed);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseStrictnessFlag(
	raw: boolean | string | undefined,
	fallback: number,
): number {
	if (typeof raw !== "string") return fallback;
	const trimmed = raw.trim();
	if (!trimmed) return fallback;
	const n = Number(trimmed);
	return Number.isFinite(n) ? n : fallback;
}

export function registerFailFastFlags(
	pi: PiFailFastApiLike,
	defaults?: FailFastPluginOptions,
): void {
	const strictnessDefault =
		defaults?.strictness !== undefined && Number.isFinite(defaults.strictness)
			? String(defaults.strictness)
			: "0.3";
	const maxBashDefault =
		defaults?.hardCaps?.maxBashSec !== undefined &&
		Number.isFinite(defaults.hardCaps.maxBashSec) &&
		defaults.hardCaps.maxBashSec > 0
			? String(defaults.hardCaps.maxBashSec)
			: undefined;
	const maxCodemodeDefault =
		defaults?.hardCaps?.maxCodemodeMs !== undefined &&
		Number.isFinite(defaults.hardCaps.maxCodemodeMs) &&
		defaults.hardCaps.maxCodemodeMs > 0
			? String(defaults.hardCaps.maxCodemodeMs)
			: undefined;
	pi.registerFlag("ff-strictness", {
		description: "Dimensionless fail-fast strictness knob in [0, 1]",
		type: "string",
		default: strictnessDefault,
	});
	pi.registerFlag("ff-max-bash-sec", {
		description: "Optional hard ceiling (seconds) for bash tool calls",
		type: "string",
		...(maxBashDefault !== undefined ? { default: maxBashDefault } : {}),
	});
	pi.registerFlag("ff-max-codemode-ms", {
		description: "Optional hard ceiling (ms) for codemode script execution",
		type: "string",
		...(maxCodemodeDefault !== undefined
			? { default: maxCodemodeDefault }
			: {}),
	});
}

export function emitLivenessNotice(
	ctx: PiFailFastContextLike | undefined,
	statusKey: string,
	event: LivenessEvent | null,
): void {
	if (!ctx?.hasUI || !ctx.ui?.setStatus) return;
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
	try {
		if (event === null || event.phase === "ok") {
			ctx.ui.setStatus(statusKey, undefined);
			return;
		}
		const silentSec = Math.round(event.tSilentMs / 1000);
		const tag = event.phase === "terminate" ? "FF-KILL" : "FF-WARN";
		ctx.ui.setStatus(
			statusKey,
			`${tag} ${event.family} (${event.reason}, silent=${silentSec}s, L=${event.liveness.toFixed(2)})`,
		);
	} catch {
		// UI failures must never interfere with tool execution or termination.
	}
}

function resolvePrefix(
	explicitPrefix: string | undefined,
	settingsPrefix: string | undefined,
): string | undefined {
	const value = explicitPrefix ?? settingsPrefix;
	return value !== undefined && value.length > 0 ? value : undefined;
}

const MAX_CODEMODE_TIMEOUT_ENTRIES = 256;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MIN_CLAMPED_TOOL_SEC = 5;

function computeRemainingToolSec(
	hardCaps: HardCaps,
	sessionStartMs: number,
	nowMs = Date.now(),
): number | undefined {
	const deadlineSec = hardCaps.sessionDeadlineSec;
	if (
		deadlineSec === undefined ||
		!Number.isFinite(deadlineSec) ||
		deadlineSec <= 0 ||
		!Number.isFinite(sessionStartMs)
	) {
		return undefined;
	}
	const remSec = deadlineSec - (nowMs - sessionStartMs) / 1000;
	const usableSec = Math.max(MIN_CLAMPED_TOOL_SEC, Math.ceil(remSec));
	const minExplicitSec = Math.min(
		hardCaps.maxBashSec ?? Infinity,
		hardCaps.defaultBashSec ?? Infinity,
		hardCaps.maxCodemodeMs !== undefined
			? Math.ceil(hardCaps.maxCodemodeMs / 1000)
			: Infinity,
	);
	if (usableSec < minExplicitSec || remSec <= 180) {
		return usableSec;
	}
	return undefined;
}

export function handleCodemodeHooks(
	pi: PiFailFastApiLike,
	getConfig: (modelOverride?: ModelMetadataLike) => RuntimeConfig,
	timeoutMap?: Map<string, number>,
	getContextMeta?: () => {
		readonly sessionId?: string;
		readonly turnIndex?: number;
		readonly sessionStartMs?: number;
	},
): void {
	const codemodeTimeoutByCallId = timeoutMap ?? new Map<string, number>();

	pi.on("tool_call", (event, ctx) => {
		const ev = event as {
			toolName?: string;
			toolCallId?: string;
			parentToolCallId?: string;
			input?: Record<string, unknown>;
		};
		if (ev.parentToolCallId !== undefined) return undefined;
		if (ev.toolName !== "codemode" || !ev.input) return undefined;
		const hardCaps = getConfig(ctx?.model).hardCaps;
		const maxMs = hardCaps.maxCodemodeMs;
		const meta = getContextMeta?.();
		const remSec =
			meta?.sessionStartMs !== undefined
				? computeRemainingToolSec(hardCaps, meta.sessionStartMs)
				: undefined;
		const remMs = remSec !== undefined ? remSec * 1000 : undefined;
		const effectiveMaxMs =
			maxMs !== undefined && remMs !== undefined
				? Math.min(maxMs, remMs)
				: (maxMs ?? remMs);
		if (typeof ev.input.code !== "string") {
			return undefined;
		}
		let nextCode = ev.input.code;
		if (effectiveMaxMs !== undefined) {
			const guard = guardCodemodeCall({ maxTimeoutMs: effectiveMaxMs });
			nextCode = guard.patchScript(nextCode);
			ev.input.code = nextCode;
		}
		const effectiveMs = extractCodemodeTimeoutMs(nextCode);
		if (effectiveMs !== undefined && ev.toolCallId) {
			if (
				!codemodeTimeoutByCallId.has(ev.toolCallId) &&
				codemodeTimeoutByCallId.size >= MAX_CODEMODE_TIMEOUT_ENTRIES
			) {
				const oldestKey = codemodeTimeoutByCallId.keys().next().value;
				if (oldestKey !== undefined) {
					codemodeTimeoutByCallId.delete(oldestKey);
				}
			}
			codemodeTimeoutByCallId.set(ev.toolCallId, effectiveMs);
		}
		return undefined;
	});

	pi.on("tool_result", (event, ctx) => {
		const ev = event as {
			toolName?: string;
			toolCallId?: string;
			parentToolCallId?: string;
			input?: Record<string, unknown>;
			isError?: boolean;
			details?: unknown;
			content?: readonly {
				readonly type: string;
				readonly text?: string;
				readonly [key: string]: unknown;
			}[];
			structuredContent?: Record<string, unknown>;
		};
		if (ev.parentToolCallId !== undefined) return undefined;
		const recordedMs = ev.toolCallId
			? codemodeTimeoutByCallId.get(ev.toolCallId)
			: undefined;
		if (ev.toolCallId) {
			codemodeTimeoutByCallId.delete(ev.toolCallId);
		}
		if (ev.toolName !== "codemode" || !ev.isError || !ev.content) {
			return undefined;
		}
		const combined = ev.content
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text ?? "")
			.join("\n");
		const baseCfg = getConfig(ctx?.model);
		const liveModel = ctx?.model ?? baseCfg.model;
		const cfg =
			liveModel && liveModel !== baseCfg.model
				? resolveRuntimeConfig({
						pressure: baseCfg.pressure,
						strictness: baseCfg.strictness,
						model: liveModel,
						hardCaps: baseCfg.hardCaps,
						...(baseCfg.spillDir ? { spillDir: baseCfg.spillDir } : {}),
						...(baseCfg.displaySpillDir
							? { displaySpillDir: baseCfg.displaySpillDir }
							: {}),
						extraAnchorPatterns: baseCfg.extraAnchorPatterns,
						forcePruneThinking: baseCfg.forcePruneThinking,
					})
				: baseCfg;
		const maxMs = cfg.hardCaps.maxCodemodeMs;
		const fullOutputPath =
			isPlainObject(ev.details) && typeof ev.details.fullOutputPath === "string"
				? ev.details.fullOutputPath
				: undefined;
		const meta = getContextMeta?.();
		const detection = detectCodemodeTimeoutText(combined, {
			...(cfg.spillDir ? { spillDir: cfg.spillDir } : {}),
			...(cfg.displaySpillDir ? { displayDir: cfg.displaySpillDir } : {}),
			...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
			...(fullOutputPath ? { fullOutputPath } : {}),
		});
		if (!detection.timedOut) return undefined;

		const inputCode =
			ev.input && typeof ev.input.code === "string" ? ev.input.code : undefined;
		const fromInputRaw = inputCode
			? extractCodemodeTimeoutMs(inputCode)
			: undefined;
		const fromInput =
			fromInputRaw !== undefined && maxMs !== undefined
				? Math.min(fromInputRaw, maxMs)
				: fromInputRaw;
		const effectiveTimeoutMs =
			recordedMs ?? fromInput ?? detection.timeoutMs ?? maxMs;

		const usage = ctx?.getContextUsage?.();
		const usageTok = usage?.tokens;
		let windowBudgetBytes = cfg.ctx.bMax;
		if (
			typeof usageTok === "number" &&
			Number.isFinite(usageTok) &&
			usageTok > 0 &&
			cfg.ctx.contextWindow > 0
		) {
			const u = clampUnit(usageTok / cfg.ctx.contextWindow);
			const occFactor = sigmoid(
				(cfg.ctx.u0 - u) / Math.max(0.01, cfg.ctx.tauU),
			);
			windowBudgetBytes = Math.round(
				Math.min(
					B_CAP,
					Math.max(B_MIN, B_MIN + (cfg.ctx.bMax - B_MIN) * occFactor),
				),
			);
		}

		const fitted = fitContentAndCodemodeSummary({
			content: ev.content,
			details: ev.details,
			...(effectiveTimeoutMs !== undefined
				? { scriptTimeoutMs: effectiveTimeoutMs }
				: {}),
			windowBudgetBytes,
			...(cfg.spillDir ? { spillDir: cfg.spillDir } : {}),
			...(cfg.displaySpillDir ? { displayDir: cfg.displaySpillDir } : {}),
			...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
			...(cfg.flat ? { flat: true } : {}),
			...(meta?.turnIndex !== undefined ? { turnIndex: meta.turnIndex } : {}),
			...(ev.toolCallId ? { callId: ev.toolCallId } : {}),
			...(inputCode ? { cmdSig: inputCode.slice(0, 120) } : {}),
			...(detection.fromSpill ? { includeTimeoutNote: true } : {}),
			...(detection.observedWallMs !== undefined
				? { observedWallMs: detection.observedWallMs }
				: {}),
			...(detection.timeoutStage
				? { timeoutStage: detection.timeoutStage }
				: {}),
		});
		if (!fitted) return undefined;

		const nextStructured =
			ev.structuredContent &&
			typeof ev.structuredContent.output === "string" &&
			ev.structuredContent.output === combined
				? {
						...ev.structuredContent,
						output: `${fitted.bodyText}\n${fitted.summary}`,
					}
				: ev.structuredContent;
		return {
			content: fitted.content,
			...(ev.details !== undefined ? { details: ev.details } : {}),
			...(nextStructured !== undefined
				? { structuredContent: nextStructured }
				: {}),
		};
	});
}

async function resolvePiBashExports(
	injected?: PiCodingAgentBashExports,
): Promise<PiCodingAgentBashExports | null> {
	if (injected) return injected;
	try {
		const modName = "@earendil-works/pi-coding-agent";
		const mod = (await import(modName)) as Partial<PiCodingAgentBashExports>;
		if (
			typeof mod.createLocalBashOperations === "function" &&
			typeof mod.createBashToolDefinition === "function"
		) {
			return mod as PiCodingAgentBashExports;
		}
		return null;
	} catch {
		return null;
	}
}

export async function failFastPlugin(
	pi: PiFailFastApiLike,
	opts: FailFastPluginOptions = {},
): Promise<{
	readonly getConfig: () => RuntimeConfig;
	readonly bashWrapped: boolean;
}> {
	registerFailFastFlags(pi, opts);

	let currentTurnIndex = 0;
	let sessionStartMs = opts.sessionStartMs ?? Date.now();
	let activeCtx: PiFailFastContextLike | undefined;
	let activeModel: ModelMetadataLike | undefined = opts.model;
	let activeSessionId = `inst_${process.pid.toString(36)}_${randomBytes(4).toString("hex")}`;
	let hasHostSessionId = false;

	const readConfig = (modelOverride?: ModelMetadataLike): RuntimeConfig => {
		const strictness = parseStrictnessFlag(
			pi.getFlag("ff-strictness"),
			opts.strictness ?? 0.3,
		);
		const pressure = parseStrictnessFlag(
			pi.getFlag("ctx-pressure"),
			opts.pressure ?? 0.5,
		);
		const flagBashSec = parsePositiveNumberFlag(pi.getFlag("ff-max-bash-sec"));
		const rawCodemodeFlag = pi.getFlag("ff-max-codemode-ms");
		let flagCodemodeMs: number | undefined;
		if (typeof rawCodemodeFlag === "string" && rawCodemodeFlag.trim() !== "") {
			const parsedCap = Number(rawCodemodeFlag.trim());
			if (
				!Number.isSafeInteger(parsedCap) ||
				parsedCap < 1 ||
				parsedCap > 2_147_483_647
			) {
				throw new RangeError(
					`ff-max-codemode-ms must be an integer in [1, 2147483647], got '${rawCodemodeFlag}'`,
				);
			}
			flagCodemodeMs = parsedCap;
		}
		if (
			opts.hardCaps?.maxCodemodeMs !== undefined &&
			(!Number.isSafeInteger(opts.hardCaps.maxCodemodeMs) ||
				opts.hardCaps.maxCodemodeMs < 1 ||
				opts.hardCaps.maxCodemodeMs > 2_147_483_647)
		) {
			throw new RangeError(
				`hardCaps.maxCodemodeMs must be an integer in [1, 2147483647], got '${opts.hardCaps.maxCodemodeMs}'`,
			);
		}
		const flagSpill = pi.getFlag("ctx-spill-dir");
		const spillDir =
			(typeof flagSpill === "string" && flagSpill.trim()) ||
			opts.spillDir ||
			path.join(os.tmpdir(), "pi-adafastfailcpt");
		const hardCaps: HardCaps = {
			...opts.hardCaps,
			...(flagBashSec !== undefined ? { maxBashSec: flagBashSec } : {}),
			...(flagCodemodeMs !== undefined
				? { maxCodemodeMs: flagCodemodeMs }
				: {}),
		};
		const resolvedModel = modelOverride ?? activeCtx?.model ?? activeModel;
		return resolveRuntimeConfig({
			...opts,
			pressure,
			strictness,
			hardCaps,
			spillDir,
			...(resolvedModel ? { model: resolvedModel } : {}),
		});
	};

	const updateSessionId = (ctx: PiFailFastContextLike | undefined): void => {
		const raw = ctx?.sessionManager?.getSessionId?.();
		if (typeof raw === "string" && raw.trim().length > 0) {
			activeSessionId = raw.trim();
			hasHostSessionId = true;
		}
	};

	const readShellSettings = (): {
		readonly shellPath?: string;
		readonly shellCommandPrefix?: string;
	} => {
		let settings:
			| {
					readonly shellPath?: string;
					readonly shellCommandPrefix?: string;
			  }
			| undefined;
		try {
			settings = pi.getSettings?.();
		} catch {
			// Pi throws until extension runtime is bound during load.
			settings = undefined;
		}
		const shellPath = opts.shellPath ?? settings?.shellPath;
		const shellCommandPrefix =
			opts.commandPrefix ?? settings?.shellCommandPrefix;
		return {
			...(shellPath !== undefined ? { shellPath } : {}),
			...(shellCommandPrefix !== undefined ? { shellCommandPrefix } : {}),
		};
	};

	const codemodeTimeoutByCallId = new Map<string, number>();
	const quantilesBySession = new Map<string, Map<string, number>>();
	const sharedFamilyQuantiles = new Map<string, number>();
	let lastQuantileSessionId = activeSessionId;
	const activeLivenessByCmd = new Map<string, LivenessEvent>();
	let bashWrapped = false;
	let degradedReason: string | undefined;

	pi.on("session_start", (_event, ctx) => {
		currentTurnIndex = 0;
		sessionStartMs = opts.sessionStartMs ?? Date.now();
		activeCtx = ctx;
		activeModel = ctx?.model ?? opts.model;
		updateSessionId(ctx);
		if (activeSessionId !== lastQuantileSessionId) {
			quantilesBySession.delete(lastQuantileSessionId);
			quantilesBySession.set(
				lastQuantileSessionId,
				new Map(sharedFamilyQuantiles),
			);
			while (quantilesBySession.size > 32) {
				const oldest = quantilesBySession.keys().next().value;
				if (oldest === undefined) break;
				quantilesBySession.delete(oldest);
			}
			sharedFamilyQuantiles.clear();
			const restored = quantilesBySession.get(activeSessionId);
			if (restored) {
				for (const [k, v] of restored) sharedFamilyQuantiles.set(k, v);
			}
			lastQuantileSessionId = activeSessionId;
		}
		activeLivenessByCmd.clear();
		codemodeTimeoutByCallId.clear();
		emitLivenessNotice(ctx, STATUS_KEY, null);
		const cfg = readConfig(activeModel);
		pi.appendEntry?.("pi-adafastfailcpt:ff-state", {
			reason: "session_start",
			strictness: cfg.strictness,
			hardCaps: cfg.hardCaps,
			bashWrapped,
		});
		if (degradedReason !== undefined) {
			pi.appendEntry?.("pi-adafastfailcpt:ff-degraded", {
				reason: degradedReason,
			});
		}
	});

	pi.on("model_select", (event, ctx) => {
		const ev = event as { model?: ModelMetadataLike };
		activeCtx = ctx ?? activeCtx;
		activeModel = ev.model ?? ctx?.model ?? activeModel;
	});

	pi.on("turn_start", (event, ctx) => {
		const ev = event as { turnIndex?: number };
		currentTurnIndex = ev.turnIndex ?? currentTurnIndex;
		activeCtx = ctx;
		activeModel = ctx?.model ?? activeModel;
		updateSessionId(ctx);
	});

	handleCodemodeHooks(pi, readConfig, codemodeTimeoutByCallId, () => ({
		...(hasHostSessionId ? { sessionId: activeSessionId } : {}),
		turnIndex: currentTurnIndex,
		sessionStartMs,
	}));

	const piExports = await resolvePiBashExports(opts.piCodingAgent);
	if (piExports) {
		let cachedShellPath: string | undefined;
		let cachedOps: BashOperationsLike | undefined;
		const getBaseOps = (): BashOperationsLike => {
			const shellPath = readShellSettings().shellPath;
			if (!cachedOps || shellPath !== cachedShellPath) {
				cachedShellPath = shellPath;
				cachedOps = piExports.createLocalBashOperations(
					shellPath !== undefined ? { shellPath } : undefined,
				);
			}
			return cachedOps;
		};
		const dynamicBaseOps: BashOperationsLike = {
			exec: (command, cwd, execOptions) =>
				getBaseOps().exec(command, cwd, execOptions),
		};

		const wrappedOps = wrapBashOperations(dynamicBaseOps, {
			getConfig: () => {
				const cfg = readConfig();
				const remSec = computeRemainingToolSec(cfg.hardCaps, sessionStartMs);
				const hardCaps: HardCaps =
					remSec !== undefined
						? {
								...cfg.hardCaps,
								maxBashSec:
									cfg.hardCaps.maxBashSec !== undefined
										? Math.min(cfg.hardCaps.maxBashSec, remSec)
										: remSec,
								...(cfg.hardCaps.defaultBashSec !== undefined
									? {
											defaultBashSec: Math.min(
												cfg.hardCaps.defaultBashSec,
												remSec,
											),
										}
									: {}),
							}
						: cfg.hardCaps;
				return {
					strictness: cfg.strictness,
					hardCaps,
					...(cfg.spillDir ? { spillDir: cfg.spillDir } : {}),
					...(cfg.displaySpillDir ? { displayDir: cfg.displaySpillDir } : {}),
					flat: cfg.flat,
					sessionId: activeSessionId,
				};
			},
			getSessionId: () => activeSessionId,
			getTurnIndex: () => currentTurnIndex,
			familyQuantiles: sharedFamilyQuantiles,
			...(opts.tickIntervalMs !== undefined
				? { tickIntervalMs: opts.tickIntervalMs }
				: {}),
			onLiveness: (event) => {
				if (event && event.phase !== "ok") {
					activeLivenessByCmd.set(event.command, event);
					emitLivenessNotice(activeCtx, STATUS_KEY, event);
					return;
				}
				if (activeLivenessByCmd.size > 0) {
					const lastKey = [...activeLivenessByCmd.keys()].at(-1);
					if (lastKey !== undefined) activeLivenessByCmd.delete(lastKey);
				}
				const nextActive = [...activeLivenessByCmd.values()].at(-1) ?? null;
				emitLivenessNotice(activeCtx, STATUS_KEY, nextActive);
			},
		});
		const initialShell = readShellSettings();
		const bashDef = piExports.createBashToolDefinition(
			opts.cwd ?? process.cwd(),
			{
				operations: wrappedOps,
				...(initialShell.shellPath
					? { shellPath: initialShell.shellPath }
					: {}),
				spawnHook: (spawnCtx) => {
					const livePrefix = resolvePrefix(
						opts.commandPrefix,
						readShellSettings().shellCommandPrefix,
					);
					return livePrefix
						? { ...spawnCtx, command: `${livePrefix}\n${spawnCtx.command}` }
						: spawnCtx;
				},
			},
		);
		pi.registerTool(bashDef);
		pi.on("user_bash", (_event, ctx) => {
			activeCtx = ctx;
			updateSessionId(ctx);
			return { operations: wrappedOps };
		});
		bashWrapped = true;
	} else {
		degradedReason = "pi_coding_agent_unavailable";
	}

	return {
		getConfig: () => readConfig(),
		bashWrapped,
	};
}

export default async function defaultFailFastPlugin(
	pi: PiFailFastApiLike,
): Promise<void> {
	await failFastPlugin(pi, loadUserPluginConfig());
}
