// L3: Standalone Pi ExtensionAPI plugin decorating local bash execution with
// streaming survival watchdog, codemode deadline guard, and non-blocking UI status.
// Module deps: mod.config, mod.watchdog ONLY.

import os from "node:os";
import path from "node:path";
import {
	type HardCaps,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
} from "../core/config.ts";
import {
	type BashOperationsLike,
	guardCodemodeCall,
	type LivenessEvent,
	wrapBashOperations,
} from "../engines/watchdog.ts";

export interface PiUiLike {
	readonly setStatus?: (key: string, text: string | undefined) => void;
}

export interface PiFailFastContextLike {
	readonly cwd?: string;
	readonly hasUI?: boolean;
	readonly mode?: string;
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
}

export interface PiCodingAgentBashExports {
	readonly createLocalBashOperations: (options?: {
		readonly shellPath?: string;
	}) => BashOperationsLike;
	readonly createBashToolDefinition: (
		cwd: string,
		options?: { readonly operations?: BashOperationsLike },
	) => unknown;
}

export interface FailFastPluginOptions extends RuntimeConfigInput {
	readonly piCodingAgent?: PiCodingAgentBashExports;
	readonly cwd?: string;
	readonly tickIntervalMs?: number;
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

export function registerFailFastFlags(pi: PiFailFastApiLike): void {
	pi.registerFlag("ff-strictness", {
		description: "Dimensionless fail-fast strictness knob in [0, 1]",
		type: "string",
		default: "0.3",
	});
	pi.registerFlag("ff-max-bash-sec", {
		description: "Optional hard ceiling (seconds) for bash tool calls",
		type: "string",
	});
	pi.registerFlag("ff-max-codemode-ms", {
		description: "Optional hard ceiling (ms) for codemode script execution",
		type: "string",
	});
}

export function emitLivenessNotice(
	ctx: PiFailFastContextLike | undefined,
	statusKey: string,
	event: LivenessEvent | null,
): void {
	if (!ctx?.hasUI || !ctx.ui?.setStatus) return;
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") return;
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
}

export function handleCodemodeHooks(
	pi: PiFailFastApiLike,
	getConfig: () => RuntimeConfig,
): void {
	pi.on("tool_call", (event) => {
		const ev = event as {
			toolName?: string;
			input?: Record<string, unknown>;
		};
		if (ev.toolName !== "codemode" || !ev.input) return undefined;
		const maxMs = getConfig().hardCaps.maxCodemodeMs;
		if (maxMs === undefined || typeof ev.input.code !== "string") {
			return undefined;
		}
		const guard = guardCodemodeCall({ maxTimeoutMs: maxMs });
		ev.input.code = guard.patchScript(ev.input.code);
		return undefined;
	});

	pi.on("tool_result", (event) => {
		const ev = event as {
			toolName?: string;
			isError?: boolean;
			details?: unknown;
			content?: readonly {
				readonly type: string;
				readonly text?: string;
				readonly [key: string]: unknown;
			}[];
			structuredContent?: Record<string, unknown>;
		};
		if (ev.toolName !== "codemode" || !ev.isError || !ev.content) {
			return undefined;
		}
		const combined = ev.content
			.filter((p) => p.type === "text" && typeof p.text === "string")
			.map((p) => p.text ?? "")
			.join("\n");
		const maxMs = getConfig().hardCaps.maxCodemodeMs;
		const guard = guardCodemodeCall(
			maxMs !== undefined ? { maxTimeoutMs: maxMs } : undefined,
		);
		const summary = guard.summarizeTimeout(ev.details, combined, ev.isError);
		if (!summary) return undefined;

		const nextContent = [...ev.content, { type: "text", text: summary }];
		const nextStructured =
			ev.structuredContent && typeof ev.structuredContent.output === "string"
				? {
						...ev.structuredContent,
						output: `${ev.structuredContent.output}\n${summary}`,
					}
				: ev.structuredContent;
		return {
			content: nextContent,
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
	registerFailFastFlags(pi);

	const readConfig = (): RuntimeConfig => {
		const strictness = parseStrictnessFlag(
			pi.getFlag("ff-strictness"),
			opts.strictness ?? 0.3,
		);
		const flagBashSec = parsePositiveNumberFlag(pi.getFlag("ff-max-bash-sec"));
		const flagCodemodeMs = parsePositiveNumberFlag(
			pi.getFlag("ff-max-codemode-ms"),
		);
		const hardCaps: HardCaps = {
			...opts.hardCaps,
			...(flagBashSec !== undefined ? { maxBashSec: flagBashSec } : {}),
			...(flagCodemodeMs !== undefined
				? { maxCodemodeMs: flagCodemodeMs }
				: {}),
		};
		return resolveRuntimeConfig({
			...opts,
			strictness,
			hardCaps,
			spillDir: opts.spillDir ?? path.join(os.tmpdir(), "pi-adafastfailcpt"),
		});
	};

	let currentTurnIndex = 0;
	let activeCtx: PiFailFastContextLike | undefined;

	pi.on("session_start", (_event, ctx) => {
		currentTurnIndex = 0;
		activeCtx = ctx;
		emitLivenessNotice(ctx, STATUS_KEY, null);
	});

	pi.on("turn_start", (event, ctx) => {
		const ev = event as { turnIndex?: number };
		currentTurnIndex = ev.turnIndex ?? currentTurnIndex;
		activeCtx = ctx;
	});

	handleCodemodeHooks(pi, readConfig);

	const piExports = await resolvePiBashExports(opts.piCodingAgent);
	let bashWrapped = false;
	if (piExports) {
		const baseOps = piExports.createLocalBashOperations();
		const wrappedOps = wrapBashOperations(baseOps, {
			getConfig: () => {
				const cfg = readConfig();
				return {
					strictness: cfg.strictness,
					hardCaps: cfg.hardCaps,
					...(cfg.spillDir ? { spillDir: cfg.spillDir } : {}),
					...(cfg.displaySpillDir ? { displayDir: cfg.displaySpillDir } : {}),
				};
			},
			getTurnIndex: () => currentTurnIndex,
			...(opts.tickIntervalMs !== undefined
				? { tickIntervalMs: opts.tickIntervalMs }
				: {}),
			onLiveness: (event) => emitLivenessNotice(activeCtx, STATUS_KEY, event),
		});
		const bashDef = piExports.createBashToolDefinition(
			opts.cwd ?? process.cwd(),
			{ operations: wrappedOps },
		);
		pi.registerTool(bashDef);
		pi.on("user_bash", (_event, ctx) => {
			activeCtx = ctx;
			return { operations: wrappedOps };
		});
		bashWrapped = true;
	}

	return {
		getConfig: readConfig,
		bashWrapped,
	};
}

export default async function defaultFailFastPlugin(
	pi: PiFailFastApiLike,
): Promise<void> {
	await failFastPlugin(pi);
}
