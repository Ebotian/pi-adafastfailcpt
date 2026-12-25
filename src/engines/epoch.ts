// L2: Slow-timescale (s, S) impulse compaction, ACT-R-inspired retention utility
// eviction ranking, deterministic StateAnchor synthesis, and generalized NL recovery.
// Module deps: mod.entropy, mod.spill, mod.telemetry ONLY (NO import from mod.config!).

import {
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	extractGenericAnchors,
} from "../core/entropy.ts";
import {
	buildCtxPtrRecord,
	CTX_PTR_MARKER,
	type CtxPtrRecord,
	removeSpillFile,
	verifyExistingSpillReadable,
} from "../core/spill.ts";
import {
	type BatchReceiptStatus,
	type CallFact,
	type IncidentState,
	type IncidentStepResult,
	type ResultFact,
	type StreamObservation,
	stepIncident,
	type TurnFacts,
} from "../estimators/incident.ts";

export type {
	BatchReceiptStatus,
	CallFact,
	IncidentState,
	IncidentStepResult,
	ResultFact,
	StreamObservation,
	TurnFacts,
};

import {
	canPruneHistoryThinking,
	computeDynamicBand,
	type DynamicBand,
	initTelemetryState,
	type ModelMetadataLike,
	observeTurnTelemetry,
	type PrefillCostObservation,
	type RhoObservation,
	type TelemetryState,
	updatePrefillCostEwma,
	updateRhoEwma,
} from "../estimators/telemetry.ts";

export {
	canPruneHistoryThinking,
	computeDynamicBand,
	type DynamicBand,
	initTelemetryState,
	type ModelMetadataLike,
	observeTurnTelemetry,
	type PrefillCostObservation,
	type RhoObservation,
	type TelemetryState,
	updatePrefillCostEwma,
	updateRhoEwma,
};

export const STATE_ANCHOR_MAX_TOK = 400;
export const TOMBSTONE_EST_TOK = 150;
export const IMAGE_BLOCK_EST_TOK = 1_200;
export const NL_WRAPUP_OFFSET_SEC = 90;
export const NL_MAX_RECOVERIES_PER_INCIDENT = 1;
export const NL_BUDGET_CUE =
	"output_budget=0; action=conclude_concisely_or_emit_minimal_tool";
export const NL_LENGTH_CUE =
	"output_token_limit_reached; action=use_incremental_edit_or_chunked_write_instead_of_rewriting_full_file";
export const NL_DEADLINE_CUE =
	"session_time_remaining<=90s; action=submit_best_result_and_conclude";

const TOOLS_REQUIRING_ARGS = new Set([
	"bash",
	"codemode",
	"read",
	"write",
	"edit",
	"cm_pty",
	"grep",
	"find",
]);

export type NlBudgetPhase = "ACTIVE" | "SOFT_CONCLUDE" | "HARD_STOP";

export interface NlWrapupState {
	readonly phase: NlBudgetPhase;
	readonly incidentRecoveries: number;
	readonly incident?: IncidentState;
}

export interface AssistantContentBlockLike {
	readonly type: string;
	readonly text?: string;
	readonly thinking?: string;
	readonly id?: string;
	readonly name?: string;
	readonly arguments?: unknown;
	readonly [key: string]: unknown;
}

export interface SessionMessageLike {
	readonly role: string;
	readonly stopReason?: string;
	readonly isError?: boolean;
	readonly toolCallId?: string;
	readonly toolName?: string;
	readonly content?: string | readonly AssistantContentBlockLike[];
	readonly nestedCalls?: {
		readonly complete?: boolean;
		readonly calls?: readonly unknown[];
	};
	readonly [key: string]: unknown;
}

export interface AssistantMessageLike {
	readonly role: string;
	readonly stopReason?: string;
	readonly content?: readonly AssistantContentBlockLike[];
}

export interface ProjectedEntryLike {
	readonly sourceEntry: {
		readonly id: string;
		readonly type: string;
		readonly message?: SessionMessageLike;
		readonly [key: string]: unknown;
	};
	readonly messages: readonly SessionMessageLike[];
}

export interface BoundaryCustomMessage {
	readonly type: "custom_message";
	readonly customType: string;
	readonly content: string;
	readonly display: false;
}

export interface BoundaryContextEdit {
	readonly type: "context_edit";
	readonly targetId: string;
	readonly replacement: {
		readonly content: readonly Record<string, unknown>[];
	} | null;
}

export type BoundaryDraftEntry = BoundaryCustomMessage | BoundaryContextEdit;

export interface StateAnchor {
	readonly epoch: number;
	readonly files_written: string[];
	readonly verified_addrs_urls: string[];
	readonly mentioned_addrs_urls?: string[];
	readonly failed_cmds: string[];
	readonly compacted_ptrs: string[];
}

export type EpochSkipReason =
	| "none"
	| "below_trigger"
	| "insufficient_reclaimable"
	| "insufficient_net_reclaim"
	| "spill_failed"
	| "turn_not_continuing"
	| "deadline_imminent";

export interface EvictionCandidate {
	readonly entryId: string;
	readonly turn: number;
	readonly age: number;
	readonly tokens: number;
	readonly reclaimTok: number;
	readonly rawText: string;
	readonly callId: string;
	readonly cmdSig: string;
	readonly isError: boolean;
	readonly existingPtr: CtxPtrRecord | null;
	readonly gzRatio: number;
	readonly uniqLineRatio: number;
	readonly effectiveEntropy: number;
	readonly refCountRecent: number;
	readonly originalBlocks?: readonly AssistantContentBlockLike[];
	readonly compactBlockIndices?: readonly number[];
}

export interface RankedEvictionCandidate extends EvictionCandidate {
	readonly utility: number;
	readonly priority: number;
}

export interface EpochSelectionResult {
	readonly triggered: boolean;
	readonly epoch: number;
	readonly currentTok: number;
	readonly projectedTok: number;
	readonly reclaimableTok: number;
	readonly reclaimedTok: number;
	readonly edits: readonly BoundaryContextEdit[];
	readonly stateAnchorEntry: BoundaryCustomMessage | null;
	readonly stateAnchor: StateAnchor | null;
	readonly evictedToolIds: readonly string[];
	readonly strippedThinkIds: readonly string[];
	readonly compactedPtrs: readonly string[];
	readonly skipReason?: EpochSkipReason;
}

export interface NlWrapupDecision {
	readonly state: NlWrapupState;
	readonly entries: readonly BoundaryCustomMessage[];
	readonly continue: boolean;
	readonly triggered: "none" | "budget" | "deadline";
	readonly step?: IncidentStepResult;
	readonly shadowStep?: IncidentStepResult;
}

export interface FailedTurnEditResult {
	readonly targetId: string;
	readonly edit: BoundaryContextEdit;
	readonly reclaimedTok: number;
}

export interface TurnBoundaryPlan {
	readonly telemetryState: TelemetryState;
	readonly band: DynamicBand;
	readonly occupancy: number;
	readonly compactionPlan: EpochSelectionResult;
	readonly wrapupDecision: NlWrapupDecision;
	readonly draftEntries: readonly BoundaryDraftEntry[];
	readonly continue: boolean;
	readonly foldedFailedTurn?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractText(
	content: string | readonly AssistantContentBlockLike[] | undefined,
): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const b of content) {
		if (b.type === "text" && typeof b.text === "string") {
			parts.push(b.text);
		}
	}
	return parts.join("\n");
}

function parseExistingCtxPtr(text: string): CtxPtrRecord | null {
	const firstLine = text.split("\n", 1)[0] ?? "";
	if (!firstLine.includes(CTX_PTR_MARKER)) return null;
	try {
		const parsed: unknown = JSON.parse(firstLine);
		if (!isPlainRecord(parsed) || typeof parsed.ptr !== "string") return null;
		const gz = typeof parsed.gz_ratio === "number" ? parsed.gz_ratio : 1;
		const uniq =
			typeof parsed.uniq_line_ratio === "number" ? parsed.uniq_line_ratio : 1;
		return {
			ctx_ptr: true,
			ptr: parsed.ptr,
			bytes: typeof parsed.bytes === "number" ? parsed.bytes : 0,
			est_tok: typeof parsed.est_tok === "number" ? parsed.est_tok : 0,
			gz_ratio: gz,
			uniq_line_ratio: uniq,
			entropy:
				typeof parsed.entropy === "number"
					? parsed.entropy
					: computeEffectiveEntropy(gz, uniq),
			exit_code: typeof parsed.exit_code === "number" ? parsed.exit_code : 0,
			cmd_sig: typeof parsed.cmd_sig === "string" ? parsed.cmd_sig : "",
			anchors: Array.isArray(parsed.anchors)
				? parsed.anchors.filter((a): a is string => typeof a === "string")
				: [],
			restore: typeof parsed.restore === "string" ? parsed.restore : "",
		};
	} catch {
		return null;
	}
}

function formatTombstone(rec: CtxPtrRecord): string {
	const compact: CtxPtrRecord = {
		ctx_ptr: true,
		ptr: rec.ptr,
		bytes: rec.bytes,
		est_tok: rec.est_tok,
		gz_ratio: rec.gz_ratio,
		uniq_line_ratio: rec.uniq_line_ratio,
		entropy: rec.entropy,
		exit_code: rec.exit_code,
		cmd_sig: rec.cmd_sig.slice(0, 80),
		anchors: rec.anchors.slice(0, 5),
		restore: rec.restore,
	};
	return JSON.stringify(compact);
}

function estimateMsgTokens(
	msg: SessionMessageLike,
	rhoHat: number,
): {
	readonly total: number;
	readonly thinking: number;
	readonly actionText: string;
} {
	const est = (s: string) => Math.ceil(s.length * rhoHat);
	if (typeof msg.content === "string") {
		const t = est(msg.content);
		return {
			total: t,
			thinking: 0,
			actionText: msg.role === "assistant" ? msg.content : "",
		};
	}
	if (!Array.isArray(msg.content)) {
		return { total: 0, thinking: 0, actionText: "" };
	}
	let total = 0;
	let thinking = 0;
	const actionParts: string[] = [];
	for (const b of msg.content) {
		if (b.type === "thinking" && typeof b.thinking === "string") {
			const t = est(b.thinking);
			total += t;
			thinking += t;
		} else if (b.type === "text" && typeof b.text === "string") {
			total += est(b.text);
			if (msg.role === "assistant") actionParts.push(b.text);
		} else if (b.type === "image") {
			total += IMAGE_BLOCK_EST_TOK;
		} else if (b.type === "toolCall") {
			const serialized = JSON.stringify({
				name: b.name,
				arguments: b.arguments,
			});
			total += est(serialized);
			actionParts.push(serialized);
		}
	}
	return {
		total,
		thinking,
		actionText: actionParts.join("\n"),
	};
}

export function estimateMessageTokens(
	msg: SessionMessageLike,
	rhoHat: number,
): number {
	return estimateMsgTokens(msg, rhoHat).total;
}

export function isTruncatedOrEmptyToolCall(
	message: AssistantMessageLike,
): boolean {
	if (message.role !== "assistant") return false;
	if (message.stopReason === "length") return true;
	if (!Array.isArray(message.content)) return false;
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		const toolName = typeof block.name === "string" ? block.name : "";
		if (!TOOLS_REQUIRING_ARGS.has(toolName)) continue;
		if (block.arguments === undefined || block.arguments === null) return true;
		if (
			isPlainRecord(block.arguments) &&
			Object.keys(block.arguments).length === 0
		) {
			return true;
		}
	}
	return false;
}

/**
 * ACT-R-inspired unnormalized retention utility score U_ret(i) > 0
 * (not a calibrated probability in [0, 1]).
 */
export function scoreRetentionUtility(params: {
	readonly age: number;
	readonly refCountRecent: number;
	readonly isError: boolean;
	readonly effectiveEntropy: number;
	readonly tauA?: number;
	readonly eta?: number;
	readonly alphaRef?: number;
	readonly betaErr?: number;
	readonly gamma?: number;
}): number {
	const tauA = params.tauA ?? 3.0;
	const eta = params.eta ?? 1.2;
	const alphaRef = params.alphaRef ?? 2.0;
	const betaErr = params.betaErr ?? 3.0;
	const gamma = params.gamma ?? 0.6;
	const age = Math.max(0, params.age);
	const refs = Math.max(0, params.refCountRecent);
	const h = Math.min(1, Math.max(0.05, params.effectiveEntropy));

	const recency = (1 + age / Math.max(0.1, tauA)) ** -eta;
	const salience =
		(1 + alphaRef * refs) * (1 + betaErr * (params.isError ? 1 : 0));
	const info = h ** gamma;
	return Math.max(1e-9, recency * salience * info);
}

export function rankEvictionCandidates(
	candidates: readonly EvictionCandidate[],
	beta = 1.0,
): RankedEvictionCandidate[] {
	const scored = candidates.map((cand) => {
		const utility = scoreRetentionUtility({
			age: cand.age,
			refCountRecent: cand.refCountRecent,
			isError: cand.isError,
			effectiveEntropy: cand.effectiveEntropy,
		});
		const priority = Math.max(1, cand.tokens) ** beta / utility;
		return {
			...cand,
			utility,
			priority,
		};
	});
	return scored.sort((a, b) => b.priority - a.priority);
}

const NETWORK_PROBE_BINS = new Set([
	"curl",
	"wget",
	"xh",
	"http",
	"httpie",
	"nc",
	"ncat",
	"nmap",
	"dig",
	"host",
	"nslookup",
]);

const NON_INSPECTION_BINS = new Set(["echo", "printf", "cat", "true", "false"]);

function normalizeUrlForMatch(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	try {
		const u = new URL(trimmed);
		const pathname = u.pathname === "/" ? "" : u.pathname;
		return `${u.protocol}//${u.host}${pathname}${u.search}`;
	} catch {
		return trimmed;
	}
}

function parseShellSegments(
	command: string,
): Array<{ readonly bin: string; readonly argsText: string }> {
	const segments: string[] = [];
	let cur = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i += 1) {
		const ch = command[i] ?? "";
		if (escaped) {
			cur += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			cur += ch;
			escaped = true;
			continue;
		}
		if (quote !== null) {
			cur += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			cur += ch;
			quote = ch;
			continue;
		}
		const next = command[i + 1] ?? "";
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			i += 1;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "\n") {
			if (cur.trim()) segments.push(cur.trim());
			cur = "";
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) segments.push(cur.trim());

	return segments.map((seg) => {
		let rest = seg.trim();
		while (/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/.test(rest)) {
			rest = rest.replace(
				/^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+/,
				"",
			);
		}
		const m = /^(\S+)([\s\S]*)$/.exec(rest);
		if (!m?.[1]) return { bin: "", argsText: "" };
		const rawBin = m[1].replace(/^["']+|["']+$/g, "");
		const base = rawBin.split("/").pop() ?? rawBin;
		return { bin: base.toLowerCase(), argsText: (m[2] ?? "").trim() };
	});
}

function isNetworkVerificationCall(
	meta:
		| {
				readonly name: string;
				readonly command: string;
				readonly targetUrl: string;
		  }
		| undefined,
	url: string,
): boolean {
	if (!meta) return false;
	const targetNorm = normalizeUrlForMatch(url);
	if (
		meta.name === "webfetch" ||
		meta.name === "web_fetch" ||
		meta.name === "fetch"
	) {
		return (
			meta.targetUrl.length > 0 &&
			normalizeUrlForMatch(meta.targetUrl) === targetNorm
		);
	}
	if (meta.name === "bash" || meta.name === "codemode") {
		const segments = parseShellSegments(meta.command);
		// Compound, short-circuit, or piped commands cannot prove a URL was actually probed.
		if (segments.length !== 1) return false;
		const seg = segments[0];
		if (!seg || !NETWORK_PROBE_BINS.has(seg.bin)) return false;
		for (const tok of seg.argsText.split(/\s+/)) {
			const cleaned = tok.replace(/^["']+|["']+$/g, "");
			if (
				cleaned.startsWith("http") &&
				normalizeUrlForMatch(cleaned) === targetNorm
			) {
				return true;
			}
		}
	}
	return false;
}

function isExecInspectionCall(
	meta:
		| {
				readonly name: string;
				readonly command: string;
				readonly targetUrl: string;
		  }
		| undefined,
): boolean {
	if (!meta) return false;
	if (meta.name === "codemode" || meta.name === "cm_pty") return true;
	if (meta.name !== "bash") return false;
	if (meta.command.includes("||") || meta.command.includes("&&")) {
		return false;
	}
	return parseShellSegments(meta.command).some(
		(seg) => seg.bin.length > 0 && !NON_INSPECTION_BINS.has(seg.bin),
	);
}

function estimateBlocksTokens(
	blocks: readonly Record<string, unknown>[],
	rhoHat: number,
): number {
	let total = 0;
	for (const b of blocks) {
		if (b.type === "thinking" && typeof b.thinking === "string") {
			total += Math.ceil(b.thinking.length * rhoHat);
		} else if (b.type === "text" && typeof b.text === "string") {
			total += Math.ceil(b.text.length * rhoHat);
		} else if (b.type === "image") {
			total += IMAGE_BLOCK_EST_TOK;
		} else if (b.type === "toolCall") {
			total += Math.ceil(
				JSON.stringify({ name: b.name, arguments: b.arguments }).length *
					rhoHat,
			);
		}
	}
	return total;
}

const BOILERPLATE_URL_HOSTS = new Set([
	"pip.pypa.io",
	"index.crates.io",
	"json-schema.org",
	"sourceforge.net",
]);

function touchRecency(set: Set<string>, value: string): void {
	set.delete(value);
	set.add(value);
}

function isMalformedUrlFragment(rawUrl: string): boolean {
	if (!rawUrl || /['"`\r\n\\<>{}[\]]/.test(rawUrl)) {
		return true;
	}
	try {
		new URL(rawUrl);
		return false;
	} catch {
		return true;
	}
}

export function isBoilerplateOrMalformedUrl(rawUrl: string): boolean {
	if (isMalformedUrlFragment(rawUrl)) return true;
	try {
		const u = new URL(rawUrl);
		const host = u.hostname.toLowerCase();
		if (BOILERPLATE_URL_HOSTS.has(host) || host.endsWith(".sourceforge.net")) {
			return true;
		}
		if (
			host === "github.com" &&
			u.pathname.startsWith("/rust-lang/crates.io-index")
		) {
			return true;
		}
		return false;
	} catch {
		return true;
	}
}

export function extractConfirmedWrites(
	entries: readonly ProjectedEntryLike[],
): { readonly filesWritten: string[]; readonly failedCmds: string[] } {
	const filesWritten = new Set<string>();
	const failedCmds = new Set<string>();
	const cmdByCallId = new Map<string, string>();
	const writePathByCallId = new Map<string, string>();
	const toolMetaByCallId = new Map<string, string>();

	for (const entry of entries) {
		for (const msg of entry.messages) {
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type !== "toolCall") continue;
					const name = typeof block.name === "string" ? block.name : "";
					const args = isPlainRecord(block.arguments) ? block.arguments : {};
					const id = typeof block.id === "string" ? block.id : "";
					if (id) {
						writePathByCallId.delete(id);
						cmdByCallId.delete(id);
						toolMetaByCallId.delete(id);
						toolMetaByCallId.set(id, name);
					}
					if (
						(name === "write" || name === "edit") &&
						typeof args.path === "string" &&
						args.path.length > 0 &&
						id
					) {
						writePathByCallId.set(id, args.path);
						cmdByCallId.set(id, `${name} ${args.path}`.slice(0, 80));
					}
					if (name === "bash" && typeof args.command === "string" && id) {
						cmdByCallId.set(
							id,
							args.command.replace(/\s+/g, " ").trim().slice(0, 80),
						);
					}
				}
			} else if (msg.role === "toolResult") {
				const isError = msg.isError === true;
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const callName = callId ? toolMetaByCallId.get(callId) : undefined;
				if (isError) {
					if (callId) {
						const cmd = cmdByCallId.get(callId);
						if (cmd) touchRecency(failedCmds, cmd);
					}
				} else if (callId) {
					const writtenPath = writePathByCallId.get(callId);
					const isWriteCall = callName === "write" || callName === "edit";
					const isWriteResult =
						!msg.toolName ||
						msg.toolName === "write" ||
						msg.toolName === "edit";
					if (writtenPath && isWriteCall && isWriteResult) {
						touchRecency(filesWritten, writtenPath);
					}
				}
				const nested =
					msg.nestedCalls ?? entry.sourceEntry.message?.nestedCalls;
				if (
					nested &&
					nested.complete !== false &&
					Array.isArray(nested.calls)
				) {
					for (const item of nested.calls) {
						if (!isPlainRecord(item)) continue;
						const name = typeof item.name === "string" ? item.name : "";
						const status = typeof item.status === "string" ? item.status : "";
						const args = isPlainRecord(item.arguments) ? item.arguments : {};
						if (status === "unfinished") continue;
						if (
							(name === "write" || name === "edit") &&
							status === "ok" &&
							typeof args.path === "string" &&
							args.path.length > 0
						) {
							touchRecency(filesWritten, args.path);
						} else if (status === "error") {
							const errSig =
								name === "bash" && typeof args.command === "string"
									? args.command.replace(/\s+/g, " ").trim().slice(0, 80)
									: (name === "write" || name === "edit") &&
											typeof args.path === "string" &&
											args.path.length > 0
										? `${name} ${args.path}`.slice(0, 80)
										: name.slice(0, 80);
							if (errSig) touchRecency(failedCmds, errSig);
						}
					}
				}
				if (callId) {
					writePathByCallId.delete(callId);
					cmdByCallId.delete(callId);
					toolMetaByCallId.delete(callId);
				}
			}
		}
	}

	return {
		filesWritten: [...filesWritten],
		failedCmds: [...failedCmds],
	};
}

export function pruneAnchorToCharLimit(
	anchor: {
		epoch: number;
		files_written: string[];
		verified_addrs_urls: string[];
		mentioned_addrs_urls?: string[];
		failed_cmds: string[];
		compacted_ptrs: string[];
	},
	maxChars: number,
): StateAnchor {
	while (JSON.stringify(anchor).length > maxChars) {
		if (anchor.mentioned_addrs_urls && anchor.mentioned_addrs_urls.length > 0) {
			anchor.mentioned_addrs_urls.shift();
			if (anchor.mentioned_addrs_urls.length === 0) {
				delete anchor.mentioned_addrs_urls;
			}
		} else if (anchor.compacted_ptrs.length > 2) {
			anchor.compacted_ptrs.shift();
		} else if (anchor.failed_cmds.length > 3) {
			anchor.failed_cmds.shift();
		} else if (anchor.verified_addrs_urls.length > 4) {
			anchor.verified_addrs_urls.shift();
		} else if (anchor.compacted_ptrs.length > 0) {
			anchor.compacted_ptrs.shift();
		} else if (anchor.failed_cmds.length > 0) {
			anchor.failed_cmds.shift();
		} else if (anchor.verified_addrs_urls.length > 0) {
			anchor.verified_addrs_urls.shift();
		} else if (anchor.files_written.length > 0) {
			anchor.files_written.shift();
		} else {
			break;
		}
	}
	return anchor;
}

export function buildStateAnchor(opts: {
	readonly epoch: number;
	readonly entries: readonly ProjectedEntryLike[];
	readonly compactedPtrs: readonly string[];
	readonly rhoHat: number;
	readonly maxTok?: number;
	readonly extraPatterns?: readonly RegExp[];
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly skipDiskWrite?: boolean;
	readonly trustedExistingPtrs?: ReadonlySet<string>;
}): StateAnchor {
	const maxTok = opts.maxTok ?? STATE_ANCHOR_MAX_TOK;
	const conservativeRho = Math.max(opts.rhoHat, 0.535);
	const maxChars = Math.floor(maxTok / conservativeRho);

	const confirmed = extractConfirmedWrites(opts.entries);
	const verifiedAddrsUrls = new Set<string>();
	const mentionedAddrsUrls = new Set<string>();
	const ptrs = new Set<string>(opts.compactedPtrs);
	const toolMetaByCallId = new Map<
		string,
		{
			readonly name: string;
			readonly command: string;
			readonly targetUrl: string;
		}
	>();
	const extra = opts.extraPatterns ?? [];

	for (const entry of opts.entries) {
		for (const msg of entry.messages) {
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type !== "toolCall") continue;
					const name = typeof block.name === "string" ? block.name : "";
					const args = isPlainRecord(block.arguments) ? block.arguments : {};
					const id = typeof block.id === "string" ? block.id : "";
					const rawCommand =
						typeof args.command === "string" ? args.command : "";
					const targetUrl = typeof args.url === "string" ? args.url.trim() : "";
					if (id) {
						// Reset any prior state for reused toolCallIds so old metadata cannot leak.
						toolMetaByCallId.delete(id);
						toolMetaByCallId.set(id, { name, command: rawCommand, targetUrl });
					}
					if (typeof args.command === "string") {
						for (const a of extractGenericAnchors(args.command, 4, extra)) {
							if (a.startsWith("0x")) {
								mentionedAddrsUrls.add(a);
							} else if (a.startsWith("http") && !isMalformedUrlFragment(a)) {
								mentionedAddrsUrls.add(a);
							}
						}
					}
				}
			} else if (msg.role === "toolResult") {
				const text = extractText(msg.content);
				const existing = parseExistingCtxPtr(text);
				const isError = msg.isError === true;
				const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
				const meta = callId ? toolMetaByCallId.get(callId) : undefined;
				if (existing) {
					const ptrReadable = opts.trustedExistingPtrs
						? opts.trustedExistingPtrs.has(existing.ptr)
						: verifyExistingSpillReadable(existing, {
								...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
								...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
								...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
								...(opts.skipDiskWrite !== undefined
									? { skipDiskWrite: opts.skipDiskWrite }
									: {}),
							});
					if (ptrReadable) {
						ptrs.add(existing.ptr);
					}
				}
				if (isError) {
					const errAnchors = existing
						? existing.anchors
						: extractGenericAnchors(text, 4, extra);
					for (const a of errAnchors) {
						if (a.startsWith("0x")) {
							if (!verifiedAddrsUrls.has(a)) mentionedAddrsUrls.add(a);
						} else if (a.startsWith("http") && !isMalformedUrlFragment(a)) {
							if (!verifiedAddrsUrls.has(a)) mentionedAddrsUrls.add(a);
						}
					}
				} else {
					const resultAnchors = existing
						? existing.anchors
						: extractGenericAnchors(text, 4, extra);
					const execOk = existing ? existing.exit_code === 0 : true;
					for (const a of resultAnchors) {
						if (a.startsWith("http")) {
							if (isBoilerplateOrMalformedUrl(a)) {
								continue;
							}
							if (execOk && isNetworkVerificationCall(meta, a)) {
								mentionedAddrsUrls.delete(a);
								verifiedAddrsUrls.add(a);
							} else if (!verifiedAddrsUrls.has(a)) {
								mentionedAddrsUrls.add(a);
							}
						} else if (a.startsWith("0x")) {
							if (execOk && isExecInspectionCall(meta)) {
								mentionedAddrsUrls.delete(a);
								verifiedAddrsUrls.add(a);
							} else if (!verifiedAddrsUrls.has(a)) {
								mentionedAddrsUrls.add(a);
							}
						}
					}
				}
				if (callId) {
					toolMetaByCallId.delete(callId);
				}
			}
		}
	}

	// Redact sensitive credentials/tokens/passwords from anchor fields.
	const mentionedSlice = [...mentionedAddrsUrls]
		.filter((x) => !verifiedAddrsUrls.has(x))
		.map((s) =>
			s
				.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1<REDACTED>")
				.replace(
					/((?:api_key|token|password|secret)\s*[:=]\s*)[^\s"',;&]+/gi,
					"$1<REDACTED>",
				)
				.replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1<REDACTED>@"),
		)
		.slice(-6);
	const mutableAnchor: {
		epoch: number;
		files_written: string[];
		verified_addrs_urls: string[];
		mentioned_addrs_urls?: string[];
		failed_cmds: string[];
		compacted_ptrs: string[];
	} = {
		epoch: opts.epoch,
		files_written: confirmed.filesWritten.slice(-8),
		verified_addrs_urls: [...verifiedAddrsUrls]
			.map((s) =>
				s
					.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1<REDACTED>")
					.replace(
						/((?:api_key|token|password|secret)\s*[:=]\s*)[^\s"',;&]+/gi,
						"$1<REDACTED>",
					)
					.replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1<REDACTED>@"),
			)
			.slice(-10),
		...(mentionedSlice.length > 0
			? { mentioned_addrs_urls: mentionedSlice }
			: {}),
		failed_cmds: confirmed.failedCmds
			.map((s) =>
				s
					.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1<REDACTED>")
					.replace(
						/((?:api_key|token|password|secret)\s*[:=]\s*)[^\s"',;&]+/gi,
						"$1<REDACTED>",
					)
					.replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1<REDACTED>@"),
			)
			.slice(-5),
		compacted_ptrs: [...ptrs].slice(-8),
	};

	return pruneAnchorToCharLimit(mutableAnchor, maxChars);
}

export function evaluateNlWrapup(opts: {
	readonly state: NlWrapupState;
	readonly message: AssistantMessageLike;
	readonly nowMs: number;
	readonly sessionDeadlineSec?: number;
	readonly sessionStartMs?: number;
	readonly wrapOffsetSec?: number;
	readonly maxRecoveries?: number;
	readonly assistMode?: "legacy" | "shadow" | "assist";
	readonly turnFacts?: TurnFacts;
}): NlWrapupDecision {
	const mode = opts.assistMode ?? "legacy";
	let shadowStep: IncidentStepResult | undefined;

	if (mode === "shadow" || mode === "assist") {
		const prevInc: IncidentState = opts.state.incident ?? {
			phase: opts.state.phase,
			truncStreak: opts.state.incidentRecoveries > 0 ? 1 : 0,
			budgetHitStreak: 0,
			extraContinueUsed: opts.state.incidentRecoveries > 0,
			repeatHintEmitted: false,
			duplicateFailureCount: 0,
			lastFailure: null,
			envEpoch: 0,
			seenEventIds: [],
			lastBranchId: "",
		};
		let facts = opts.turnFacts;
		if (!facts) {
			const calls: CallFact[] = [];
			const results: ResultFact[] = [];
			let hasTrustedBudget = false;
			if (Array.isArray(opts.message.content)) {
				for (let idx = 0; idx < opts.message.content.length; idx += 1) {
					const b = opts.message.content[idx];
					if (
						b.type === "thinking" &&
						typeof b.thinking === "string" &&
						/(?:^|\n)reasoning_budget=0(?:;\s*action=conclude)?\s*$/.test(
							b.thinking,
						)
					) {
						hasTrustedBudget = true;
					}
					if (b.type === "toolCall") {
						const toolName = typeof b.name === "string" ? b.name : "";
						const id = typeof b.id === "string" && b.id ? b.id : `tc_${idx}`;
						const args =
							typeof b.arguments === "object" &&
							b.arguments !== null &&
							!Array.isArray(b.arguments)
								? (b.arguments as Record<string, unknown>)
								: null;
						const hasArgs = args !== null && Object.keys(args).length > 0;
						calls.push({
							callId: id,
							toolName,
							hasArgs,
							...(!hasArgs && TOOLS_REQUIRING_ARGS.has(toolName)
								? {
										missingRequiredKey:
											toolName === "codemode"
												? "code"
												: toolName === "bash"
													? "command"
													: "path",
									}
								: {}),
						});
						if (opts.message.stopReason === "length") {
							results.push({
								callId: id,
								toolName,
								isError: true,
								hostRejectedNotRun: true,
								hostAlreadyReportedNotRun: false,
							});
						} else {
							results.push({
								callId: id,
								toolName,
								isError: false,
								executed: true,
							});
						}
					}
				}
			}
			facts = {
				sessionId: "standalone",
				branchId: "main",
				messageEntryId: `standalone_${opts.nowMs}_${prevInc.seenEventIds.length}`,
				outcome: "stop",
				stopReason: opts.message.stopReason ?? "stop",
				trustedSource: true,
				trustedBudgetHit: hasTrustedBudget,
				willContinue: false,
				externalContinue: false,
				nowMs: opts.nowMs,
				...(opts.sessionStartMs !== undefined
					? { sessionStartMs: opts.sessionStartMs }
					: {}),
				...(opts.sessionDeadlineSec !== undefined
					? { sessionDeadlineSec: opts.sessionDeadlineSec }
					: {}),
				calls,
				results,
			};
		}
		const step = stepIncident({ state: prevInc, facts });
		if (mode === "assist") {
			const nextEntries: BoundaryCustomMessage[] =
				step.hint.text.length > 0
					? [
							{
								type: "custom_message",
								customType:
									step.triggered === "deadline"
										? "nl-wrapup-deadline"
										: "nl-wrapup-budget",
								content: step.hint.text,
								display: false,
							},
						]
					: [];
			return {
				state: {
					phase: step.state.phase,
					incidentRecoveries: step.state.extraContinueUsed ? 1 : 0,
					incident: step.state,
				},
				entries: nextEntries,
				continue: step.continueExtra || step.deadlineContinue,
				triggered: step.triggered,
				step,
			};
		}
		shadowStep = step;
	}

	const wrapOffsetSec = opts.wrapOffsetSec ?? NL_WRAPUP_OFFSET_SEC;
	const maxRecoveries = opts.maxRecoveries ?? NL_MAX_RECOVERIES_PER_INCIDENT;

	if (opts.state.phase === "SOFT_CONCLUDE") {
		return {
			state: {
				...opts.state,
				phase: "HARD_STOP",
				...(shadowStep ? { incident: shadowStep.state } : {}),
			},
			entries: [],
			continue: false,
			triggered: "none",
			...(shadowStep ? { shadowStep } : {}),
		};
	}
	if (opts.state.phase === "HARD_STOP") {
		return {
			state: {
				...opts.state,
				...(shadowStep ? { incident: shadowStep.state } : {}),
			},
			entries: [],
			continue: false,
			triggered: "none",
			...(shadowStep ? { shadowStep } : {}),
		};
	}

	// Only emit deadline wrap-up cues when hardCaps.sessionDeadlineSec is explicitly set.
	if (
		opts.sessionDeadlineSec !== undefined &&
		Number.isFinite(opts.sessionDeadlineSec) &&
		opts.sessionDeadlineSec > 0 &&
		opts.sessionStartMs !== undefined &&
		Number.isFinite(opts.sessionStartMs)
	) {
		const effectiveOffsetSec = Math.min(
			wrapOffsetSec,
			opts.sessionDeadlineSec * 0.2,
		);
		const deadlineWindowMs = Math.max(
			0,
			(opts.sessionDeadlineSec - effectiveOffsetSec) * 1000,
		);
		if (opts.nowMs >= opts.sessionStartMs + deadlineWindowMs) {
			const cue =
				effectiveOffsetSec === NL_WRAPUP_OFFSET_SEC
					? NL_DEADLINE_CUE
					: `session_time_remaining<=${Math.ceil(effectiveOffsetSec)}s; action=submit_best_result_and_conclude`;
			return {
				state: {
					...opts.state,
					phase: "SOFT_CONCLUDE",
					...(shadowStep ? { incident: shadowStep.state } : {}),
				},
				entries: [
					{
						type: "custom_message",
						customType: "nl-wrapup-deadline",
						content: cue,
						display: false,
					},
				],
				continue: true,
				triggered: "deadline",
				...(shadowStep ? { shadowStep } : {}),
			};
		}
	}

	if (isTruncatedOrEmptyToolCall(opts.message)) {
		if (opts.state.incidentRecoveries < maxRecoveries) {
			const cue =
				opts.message.stopReason === "length" ? NL_LENGTH_CUE : NL_BUDGET_CUE;
			return {
				state: {
					...opts.state,
					incidentRecoveries: opts.state.incidentRecoveries + 1,
					...(shadowStep ? { incident: shadowStep.state } : {}),
				},
				entries: [
					{
						type: "custom_message",
						customType: "nl-wrapup-budget",
						content: cue,
						display: false,
					},
				],
				continue: true,
				triggered: "budget",
				...(shadowStep ? { shadowStep } : {}),
			};
		}
		return {
			state: {
				...opts.state,
				...(shadowStep ? { incident: shadowStep.state } : {}),
			},
			entries: [],
			continue: false,
			triggered: "none",
			...(shadowStep ? { shadowStep } : {}),
		};
	}

	return {
		state: {
			...opts.state,
			incidentRecoveries: 0,
			...(shadowStep ? { incident: shadowStep.state } : {}),
		},
		entries: [],
		continue: false,
		triggered: "none",
		...(shadowStep ? { shadowStep } : {}),
	};
}

// Field names attached to plain openai-completions reasoning text (not cryptographic signatures).
const PLAIN_REASONING_FIELD_SIGNATURES = new Set([
	"reasoning_content",
	"reasoning",
	"reasoning_text",
]);

function isProtectedThinkingBlock(b: AssistantContentBlockLike): boolean {
	if (b.type === "redacted_thinking") return true;
	if (b.type !== "thinking") return false;
	if (
		b.signature !== undefined ||
		b.encrypted_content !== undefined ||
		b.redacted === true
	) {
		return true;
	}
	if (b.thinkingSignature !== undefined) {
		return !(
			typeof b.thinkingSignature === "string" &&
			PLAIN_REASONING_FIELD_SIGNATURES.has(b.thinkingSignature)
		);
	}
	return false;
}

function eligibleHistory(
	entry: ProjectedEntryLike,
	provenance: string | undefined,
	allowPruneThinking: boolean,
	forcePruneThinking: boolean,
): { readonly canPruneThinking: boolean; readonly canEvictTool: boolean } {
	const id = entry.sourceEntry?.id;
	if (typeof id !== "string" || id.trim() === "") {
		return { canPruneThinking: false, canEvictTool: false };
	}
	const primary = entry.messages[0];
	if (!primary || primary.role === "user") {
		return { canPruneThinking: false, canEvictTool: false };
	}
	if (primary.role === "toolResult") {
		return { canPruneThinking: false, canEvictTool: true };
	}
	if (primary.role === "assistant" && Array.isArray(primary.content)) {
		if (!allowPruneThinking) {
			return { canPruneThinking: false, canEvictTool: false };
		}
		if (forcePruneThinking) {
			return { canPruneThinking: true, canEvictTool: false };
		}
		// Never strip cryptographically signed, encrypted, or redacted thinking blocks.
		const hasProtectedBlock = primary.content.some((b) =>
			isProtectedThinkingBlock(b),
		);
		if (hasProtectedBlock) {
			return { canPruneThinking: false, canEvictTool: false };
		}
		// Require explicit known non-restricted source provenance unless forced.
		const prov = (provenance ?? "").trim();
		if (
			!prov ||
			/anthropic|deepseek|google|gemini|vertex|bedrock/i.test(prov)
		) {
			return { canPruneThinking: false, canEvictTool: false };
		}
		return { canPruneThinking: true, canEvictTool: false };
	}
	return { canPruneThinking: false, canEvictTool: false };
}

export function selectEpochActions(opts: {
	readonly entries: readonly ProjectedEntryLike[];
	readonly epoch: number;
	readonly band: DynamicBand;
	readonly reportedCtxTok?: number;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly extraAnchorPatterns?: readonly RegExp[];
	readonly skipDiskWrite?: boolean;
	readonly forcePruneThinking?: boolean;
	readonly remainingSec?: number;
	readonly emergencyOverflow?: boolean;
}): EpochSelectionResult {
	const rhoHat = opts.band.state.rhoHat;
	const policy = opts.band.policy;
	const extra = opts.extraAnchorPatterns ?? [];

	const entryTurns: number[] = [];
	const cmdByCallId = new Map<string, string>();
	const recentActionTexts: string[] = [];
	let turnCounter = 0;
	let reconstructedTok = 0;

	// Pass 1: compute turn indices, total tokens, and recent action window ONLY
	// (do NOT pre-bind cmdByCallId across future entries, preventing reused-ID leaks).
	for (const entry of opts.entries) {
		const primary = entry.messages[0];
		if (primary?.role === "assistant") {
			turnCounter += 1;
		}
		entryTurns.push(turnCounter);
		for (const msg of entry.messages) {
			const est = estimateMsgTokens(msg, rhoHat);
			reconstructedTok += est.total;
			if (msg.role === "assistant" && est.actionText.length > 0) {
				recentActionTexts.push(est.actionText);
			}
		}
	}

	const hasReportedTok =
		opts.reportedCtxTok !== undefined &&
		Number.isFinite(opts.reportedCtxTok) &&
		opts.reportedCtxTok > 0;
	const currentTok = hasReportedTok
		? (opts.reportedCtxTok as number)
		: reconstructedTok;
	if (currentTok < opts.band.triggerTok) {
		return {
			triggered: false,
			epoch: opts.epoch,
			currentTok,
			projectedTok: currentTok,
			reclaimableTok: 0,
			reclaimedTok: 0,
			edits: [],
			stateAnchorEntry: null,
			stateAnchor: null,
			evictedToolIds: [],
			strippedThinkIds: [],
			compactedPtrs: [],
			skipReason: "below_trigger",
		};
	}

	// When rhoHat over-estimated history tokens relative to authoritative provider usage,
	// down-calibrate per-entry reclaim accounting by currentTok / reconstructedTok.
	const estRho =
		hasReportedTok && reconstructedTok > currentTok && reconstructedTok > 0
			? rhoHat * (currentTok / reconstructedTok)
			: rhoHat;

	const recentWindowText = recentActionTexts.slice(-4).join("\n");
	const toolCandidates: EvictionCandidate[] = [];
	const thinkCandidates: Array<{
		entryId: string;
		reclaimTok: number;
		strippedContent: Record<string, unknown>[];
	}> = [];
	const existingPtrPaths: string[] = [];
	const seenEntryIds = new Set<string>();
	let currentProvenance: string | undefined;

	for (let i = 0; i < opts.entries.length; i += 1) {
		const entry = opts.entries[i];
		if (!entry) continue;
		const srcType = entry.sourceEntry?.type;
		if (srcType === "model_change") {
			const prov = [
				typeof entry.sourceEntry.provider === "string"
					? entry.sourceEntry.provider
					: "",
				typeof entry.sourceEntry.modelId === "string"
					? entry.sourceEntry.modelId
					: "",
			]
				.join(" ")
				.trim();
			currentProvenance = prov || undefined;
			continue;
		}
		const primary = entry.messages[0];
		if (!primary) continue;
		const entryId = entry.sourceEntry.id;
		if (seenEntryIds.has(entryId)) continue;
		seenEntryIds.add(entryId);
		const turn = entryTurns[i] ?? 0;
		const age = Math.max(0, turnCounter - turn);

		// Streaming single-pass toolCall binding so reused IDs never leak forward/backward.
		if (primary.role === "assistant" && Array.isArray(primary.content)) {
			for (const b of primary.content) {
				if (b.type === "toolCall" && typeof b.id === "string") {
					const args = isPlainRecord(b.arguments) ? b.arguments : {};
					const sig =
						typeof args.command === "string"
							? args.command
							: typeof args.path === "string"
								? args.path
								: typeof args.code === "string"
									? args.code.slice(0, 120)
									: "";
					cmdByCallId.delete(b.id);
					cmdByCallId.set(b.id, sig.replace(/\s+/g, " ").trim().slice(0, 120));
				}
			}
		}

		const msgProvenance =
			primary.role === "assistant"
				? [
						typeof primary.provider === "string" ? primary.provider : "",
						typeof primary.api === "string" ? primary.api : "",
						typeof primary.model === "string" ? primary.model : "",
						typeof entry.sourceEntry.provider === "string"
							? entry.sourceEntry.provider
							: "",
					]
						.join(" ")
						.trim()
				: "";
		const elig = eligibleHistory(
			entry,
			primary.role === "assistant"
				? msgProvenance || currentProvenance
				: undefined,
			opts.band.allowPruneThinking,
			opts.forcePruneThinking === true,
		);

		if (
			elig.canPruneThinking &&
			primary.role === "assistant" &&
			age >= policy.keepRecentTurns &&
			Array.isArray(primary.content)
		) {
			const hasThink = primary.content.some((b) => b.type === "thinking");
			if (hasThink) {
				const est = estimateMsgTokens(primary, estRho);
				if (est.thinking > 0) {
					const kept = primary.content
						.filter((b) => b.type !== "thinking")
						.map((b) => ({ ...b }));
					const strippedContent: Record<string, unknown>[] =
						kept.length > 0
							? kept
							: [{ type: "text", text: "[thinking compacted]" }];
					const actualThinkReclaim =
						est.total - estimateBlocksTokens(strippedContent, estRho);
					if (actualThinkReclaim > 0) {
						thinkCandidates.push({
							entryId: entry.sourceEntry.id,
							reclaimTok: actualThinkReclaim,
							strippedContent,
						});
					}
				}
			}
		} else if (
			elig.canEvictTool &&
			primary.role === "toolResult" &&
			age >= policy.minToolAge
		) {
			const hasNonText =
				Array.isArray(primary.content) &&
				primary.content.some((b) => b.type !== "text");
			const hasEmbeddedPtrBlock =
				Array.isArray(primary.content) &&
				primary.content.length > 1 &&
				primary.content.some(
					(b) =>
						b.type === "text" &&
						typeof b.text === "string" &&
						parseExistingCtxPtr(b.text) !== null,
				);
			if (
				(hasNonText || hasEmbeddedPtrBlock) &&
				Array.isArray(primary.content)
			) {
				const compactBlockIndices: number[] = [];
				const targetedTexts: string[] = [];
				let totalEstTok = 0;
				let totalReclaimTok = 0;
				for (let bIdx = 0; bIdx < primary.content.length; bIdx += 1) {
					const block = primary.content[bIdx];
					if (block?.type !== "text" || typeof block.text !== "string") {
						continue;
					}
					const blockPtr = parseExistingCtxPtr(block.text);
					if (blockPtr) {
						const isReadable = verifyExistingSpillReadable(blockPtr, {
							...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
							...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
							...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
							...(opts.skipDiskWrite !== undefined
								? { skipDiskWrite: opts.skipDiskWrite }
								: {}),
						});
						if (!isReadable) continue;
						existingPtrPaths.push(blockPtr.ptr);
					}
					const isAlreadyBlockTombstone =
						blockPtr !== null && !block.text.includes("\n---slice---\n");
					if (isAlreadyBlockTombstone) continue;
					const blockTok = Math.ceil(block.text.length * estRho);
					if (blockTok < policy.minToolTok) continue;
					const blockReclaim = Math.max(0, blockTok - TOMBSTONE_EST_TOK);
					if (blockReclaim <= 0) continue;
					compactBlockIndices.push(bIdx);
					targetedTexts.push(block.text);
					totalEstTok += blockTok;
					totalReclaimTok += blockReclaim;
				}
				if (compactBlockIndices.length === 0 || totalReclaimTok <= 0) continue;
				const combinedTargeted = targetedTexts.join("\n");
				const gzRatio = computeGzRatio(combinedTargeted);
				const uniqLineRatio = computeUniqLineRatio(combinedTargeted);
				const effectiveEntropy = computeEffectiveEntropy(
					gzRatio,
					uniqLineRatio,
				);
				const anchors = extractGenericAnchors(combinedTargeted, 12, extra);
				let refCountRecent = 0;
				for (const a of anchors) {
					if (a.length >= 4 && recentWindowText.includes(a)) {
						refCountRecent += 1;
					}
				}
				const callId =
					typeof primary.toolCallId === "string"
						? primary.toolCallId
						: entry.sourceEntry.id;
				toolCandidates.push({
					entryId: entry.sourceEntry.id,
					turn,
					age,
					tokens: totalEstTok,
					reclaimTok: totalReclaimTok,
					rawText: combinedTargeted,
					callId,
					cmdSig: cmdByCallId.get(callId) ?? "",
					isError: primary.isError === true,
					existingPtr: null,
					gzRatio,
					uniqLineRatio,
					effectiveEntropy,
					refCountRecent,
					originalBlocks: primary.content,
					compactBlockIndices,
				});
				continue;
			}

			const rawText = extractText(primary.content);
			const existingPtr = parseExistingCtxPtr(rawText);
			if (existingPtr) {
				const isReadable = verifyExistingSpillReadable(existingPtr, {
					...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
					...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
					...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
					...(opts.skipDiskWrite !== undefined
						? { skipDiskWrite: opts.skipDiskWrite }
						: {}),
				});
				if (!isReadable) continue;
				existingPtrPaths.push(existingPtr.ptr);
			}
			const isAlreadyTombstone =
				existingPtr !== null && !rawText.includes("\n---slice---\n");
			if (isAlreadyTombstone) continue;

			const estTok = estimateMsgTokens(primary, estRho).total;
			if (estTok < policy.minToolTok) continue;

			const gzRatio = existingPtr
				? existingPtr.gz_ratio
				: computeGzRatio(rawText);
			const uniqLineRatio = existingPtr
				? existingPtr.uniq_line_ratio
				: computeUniqLineRatio(rawText);
			const effectiveEntropy = existingPtr
				? existingPtr.entropy
				: computeEffectiveEntropy(gzRatio, uniqLineRatio);
			const anchors = existingPtr
				? existingPtr.anchors
				: extractGenericAnchors(rawText, 12, extra);
			let refCountRecent = 0;
			for (const a of anchors) {
				if (a.length >= 4 && recentWindowText.includes(a)) {
					refCountRecent += 1;
				}
			}
			const reclaimTok = Math.max(0, estTok - TOMBSTONE_EST_TOK);
			if (reclaimTok > 0) {
				const callId =
					typeof primary.toolCallId === "string"
						? primary.toolCallId
						: entry.sourceEntry.id;
				const cmdSig = cmdByCallId.get(callId) ?? "";
				if (typeof primary.toolCallId === "string") {
					cmdByCallId.delete(primary.toolCallId);
				}
				toolCandidates.push({
					entryId: entry.sourceEntry.id,
					turn,
					age,
					tokens: estTok,
					reclaimTok,
					rawText,
					callId,
					cmdSig,
					isError: primary.isError === true,
					existingPtr,
					gzRatio,
					uniqLineRatio,
					effectiveEntropy,
					refCountRecent,
				});
			}
		}
	}

	const totalThinkReclaim = thinkCandidates.reduce(
		(s, c) => s + c.reclaimTok,
		0,
	);
	const totalToolReclaim = toolCandidates.reduce((s, c) => s + c.reclaimTok, 0);
	const reclaimableTok = totalThinkReclaim + totalToolReclaim;

	if (reclaimableTok < opts.band.minReclaimTok) {
		return {
			triggered: false,
			epoch: opts.epoch,
			currentTok,
			projectedTok: currentTok,
			reclaimableTok,
			reclaimedTok: 0,
			edits: [],
			stateAnchorEntry: null,
			stateAnchor: null,
			evictedToolIds: [],
			strippedThinkIds: [],
			compactedPtrs: [],
			skipReason: "insufficient_reclaimable",
		};
	}

	const edits: BoundaryContextEdit[] = [];
	const strippedThinkIds: string[] = [];
	const evictedToolIds: string[] = [];
	const compactedPtrs: string[] = [...existingPtrPaths];
	const createdFiles: string[] = [];
	let rawEditsReclaimedTok = 0;

	// Prune all stale thinking blocks in one cache-invalidation epoch so later
	// superseded thoughts are not re-prefilled after paying the prefix miss.
	for (const tc of thinkCandidates) {
		edits.push({
			type: "context_edit",
			targetId: tc.entryId,
			replacement: { content: tc.strippedContent },
		});
		strippedThinkIds.push(tc.entryId);
		rawEditsReclaimedTok += tc.reclaimTok;
	}

	const ranked = rankEvictionCandidates(toolCandidates);
	for (const cand of ranked) {
		if (
			currentTok - rawEditsReclaimedTok + STATE_ANCHOR_MAX_TOK <=
				opts.band.targetLowTok &&
			rawEditsReclaimedTok - STATE_ANCHOR_MAX_TOK >= opts.band.minReclaimTok
		) {
			break;
		}
		if (cand.originalBlocks && cand.compactBlockIndices) {
			const nextContent: Record<string, unknown>[] = cand.originalBlocks.map(
				(b) => ({ ...b }),
			);
			let compactedAny = false;
			let actualReclaim = 0;
			const blockCreatedFiles: string[] = [];
			for (const idx of cand.compactBlockIndices) {
				const origBlock = cand.originalBlocks[idx];
				if (!origBlock || typeof origBlock.text !== "string") continue;
				const blockText = origBlock.text;
				let blockPtr = parseExistingCtxPtr(blockText);
				let writtenHostPath: string | null = null;
				if (!blockPtr) {
					const blockGz = computeGzRatio(blockText);
					const blockUniq = computeUniqLineRatio(blockText);
					const blockH = computeEffectiveEntropy(blockGz, blockUniq);
					const blockAnchors = extractGenericAnchors(blockText, 12, extra);
					const blockTok = Math.ceil(blockText.length * estRho);
					const built = buildCtxPtrRecord({
						rawData: blockText,
						turnIndex: cand.turn,
						callId: `${cand.callId}_b${idx}`,
						...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
						...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
						...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
						...(opts.flat !== undefined ? { flat: opts.flat } : {}),
						estTok: blockTok,
						gzRatio: blockGz,
						uniqLineRatio: blockUniq,
						entropy: blockH,
						exitCode: cand.isError ? 1 : 0,
						cmdSig: cand.cmdSig,
						anchors: blockAnchors,
						...(opts.skipDiskWrite !== undefined
							? { skipDiskWrite: opts.skipDiskWrite }
							: {}),
					});
					if (built.status === "failed") {
						continue;
					}
					writtenHostPath = built.writtenHostPath;
					blockPtr = built.record;
				}
				const tombstoneText = formatTombstone(blockPtr);
				const beforeTok = Math.ceil(blockText.length * estRho);
				const afterTok = Math.ceil(tombstoneText.length * estRho);
				const blockNet = beforeTok - afterTok;
				if (blockNet <= 0) {
					removeSpillFile(writtenHostPath);
					continue;
				}
				if (writtenHostPath) blockCreatedFiles.push(writtenHostPath);
				nextContent[idx] = { type: "text", text: tombstoneText };
				compactedPtrs.push(blockPtr.ptr);
				actualReclaim += blockNet;
				compactedAny = true;
			}
			if (!compactedAny) {
				for (const f of blockCreatedFiles) removeSpillFile(f);
				continue;
			}
			createdFiles.push(...blockCreatedFiles);
			edits.push({
				type: "context_edit",
				targetId: cand.entryId,
				replacement: { content: nextContent },
			});
			evictedToolIds.push(cand.entryId);
			rawEditsReclaimedTok += actualReclaim;
			continue;
		}
		let ptr = cand.existingPtr;
		let writtenHostPath: string | null = null;
		if (!ptr) {
			const anchors = extractGenericAnchors(cand.rawText, 12, extra);
			const built = buildCtxPtrRecord({
				rawData: cand.rawText,
				turnIndex: cand.turn,
				callId: cand.callId,
				...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
				...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
				...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
				...(opts.flat !== undefined ? { flat: opts.flat } : {}),
				estTok: cand.tokens,
				gzRatio: cand.gzRatio,
				uniqLineRatio: cand.uniqLineRatio,
				entropy: cand.effectiveEntropy,
				exitCode: cand.isError ? 1 : 0,
				cmdSig: cand.cmdSig,
				anchors,
				...(opts.skipDiskWrite !== undefined
					? { skipDiskWrite: opts.skipDiskWrite }
					: {}),
				...(opts.forcePruneThinking !== undefined
					? { forcePruneThinking: opts.forcePruneThinking }
					: {}),
			});
			if (built.status === "failed") {
				continue;
			}
			writtenHostPath = built.writtenHostPath;
			ptr = built.record;
		}
		const tombstoneText = formatTombstone(ptr);
		const beforeTok = cand.tokens;
		const afterTok = estimateBlocksTokens(
			[{ type: "text", text: tombstoneText }],
			estRho,
		);
		const actualReclaim = beforeTok - afterTok;
		if (actualReclaim <= 0) {
			removeSpillFile(writtenHostPath);
			continue;
		}
		if (writtenHostPath) createdFiles.push(writtenHostPath);
		edits.push({
			type: "context_edit",
			targetId: cand.entryId,
			replacement: { content: [{ type: "text", text: tombstoneText }] },
		});
		evictedToolIds.push(cand.entryId);
		compactedPtrs.push(ptr.ptr);
		rawEditsReclaimedTok += actualReclaim;
	}

	if (edits.length === 0) {
		for (const f of createdFiles) removeSpillFile(f);
		return {
			triggered: false,
			epoch: opts.epoch,
			currentTok,
			projectedTok: currentTok,
			reclaimableTok,
			reclaimedTok: 0,
			edits: [],
			stateAnchorEntry: null,
			stateAnchor: null,
			evictedToolIds: [],
			strippedThinkIds: [],
			compactedPtrs: [],
			skipReason: "spill_failed",
		};
	}

	const nextEpoch = opts.epoch + 1;
	const stateAnchor = buildStateAnchor({
		epoch: nextEpoch,
		entries: opts.entries,
		compactedPtrs,
		rhoHat: estRho,
		extraPatterns: extra,
		trustedExistingPtrs: new Set(compactedPtrs),
		...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts.skipDiskWrite !== undefined
			? { skipDiskWrite: opts.skipDiskWrite }
			: {}),
	});
	const stateAnchorEntry: BoundaryCustomMessage = {
		type: "custom_message",
		customType: "state-anchor",
		content: JSON.stringify(stateAnchor),
		display: false,
	};
	const anchorTok = Math.ceil(stateAnchorEntry.content.length * estRho);
	const netReclaimedTok = rawEditsReclaimedTok - anchorTok;
	if (netReclaimedTok <= 0 || netReclaimedTok < opts.band.minReclaimTok) {
		for (const f of createdFiles) removeSpillFile(f);
		return {
			triggered: false,
			epoch: opts.epoch,
			currentTok,
			projectedTok: currentTok,
			reclaimableTok,
			reclaimedTok: 0,
			edits: [],
			stateAnchorEntry: null,
			stateAnchor: null,
			evictedToolIds: [],
			strippedThinkIds: [],
			compactedPtrs: [],
			skipReason: "insufficient_net_reclaim",
		};
	}

	const projectedTok = Math.max(0, currentTok - netReclaimedTok);
	if (
		opts.remainingSec !== undefined &&
		Number.isFinite(opts.remainingSec) &&
		opts.emergencyOverflow !== true
	) {
		const actualReprefillSec =
			(projectedTok * opts.band.state.prefillMsPerTokHat) / 1000;
		if (opts.remainingSec <= actualReprefillSec * 2.5) {
			for (const f of createdFiles) removeSpillFile(f);
			return {
				triggered: false,
				epoch: opts.epoch,
				currentTok,
				projectedTok: currentTok,
				reclaimableTok,
				reclaimedTok: 0,
				edits: [],
				stateAnchorEntry: null,
				stateAnchor: null,
				evictedToolIds: [],
				strippedThinkIds: [],
				compactedPtrs: [],
				skipReason: "deadline_imminent",
			};
		}
	}

	return {
		triggered: true,
		epoch: nextEpoch,
		currentTok,
		projectedTok,
		reclaimableTok,
		reclaimedTok: netReclaimedTok,
		edits,
		stateAnchorEntry,
		stateAnchor,
		evictedToolIds,
		strippedThinkIds,
		compactedPtrs: [...new Set(compactedPtrs)],
		skipReason: "none",
	};
}

export function planFailedTurnEdit(opts: {
	readonly enabled?: boolean;
	readonly forcePruneThinking?: boolean;
	readonly allowPruneThinking: boolean;
	readonly entries: readonly ProjectedEntryLike[];
	readonly messageEntryId?: string;
	readonly message: AssistantMessageLike;
	readonly receiptStatus?: BatchReceiptStatus | string;
	readonly rhoHat: number;
	readonly existingEditTargetIds?: ReadonlySet<string>;
	readonly provenance?: string;
}): FailedTurnEditResult | null {
	if (
		opts.enabled !== true ||
		opts.forcePruneThinking === true ||
		!opts.allowPruneThinking
	) {
		return null;
	}
	if (
		opts.receiptStatus !== "skipped" ||
		opts.message.stopReason !== "length"
	) {
		return null;
	}
	const targetId =
		typeof opts.messageEntryId === "string" ? opts.messageEntryId.trim() : "";
	if (!targetId || opts.existingEditTargetIds?.has(targetId)) {
		return null;
	}

	let matchedCount = 0;
	let matchedEntry: ProjectedEntryLike | null = null;
	let activeProvenance = opts.provenance;
	for (const entry of opts.entries) {
		const srcType = entry.sourceEntry?.type;
		if (srcType === "model_change") {
			const p = [
				typeof entry.sourceEntry.provider === "string"
					? entry.sourceEntry.provider
					: "",
				typeof entry.sourceEntry.modelId === "string"
					? entry.sourceEntry.modelId
					: "",
			]
				.join(" ")
				.trim();
			if (p) activeProvenance = p;
		}
		if (entry.sourceEntry?.id === targetId) {
			matchedCount += 1;
			matchedEntry = entry;
		}
	}
	if (matchedCount !== 1 || !matchedEntry) {
		return null;
	}

	const primary = matchedEntry.messages[0];
	if (primary?.role !== "assistant" || !Array.isArray(primary.content)) {
		return null;
	}
	const msgProv = [
		typeof primary.provider === "string" ? primary.provider : "",
		typeof primary.api === "string" ? primary.api : "",
		typeof primary.model === "string" ? primary.model : "",
		typeof matchedEntry.sourceEntry.provider === "string"
			? matchedEntry.sourceEntry.provider
			: "",
	]
		.join(" ")
		.trim();
	const elig = eligibleHistory(
		matchedEntry,
		msgProv || activeProvenance,
		opts.allowPruneThinking,
		false,
	);
	if (!elig.canPruneThinking) {
		return null;
	}

	const hasThink = primary.content.some((b) => b.type === "thinking");
	if (!hasThink) {
		return null;
	}

	const kept = primary.content
		.filter((b) => b.type !== "thinking")
		.map((b) => ({ ...b }));
	if (kept.length === 0) {
		return null;
	}

	const beforeTok = estimateMsgTokens(primary, opts.rhoHat).total;
	const afterTok = estimateMsgTokens(
		{
			role: "assistant",
			content: kept as unknown as readonly AssistantContentBlockLike[],
		},
		opts.rhoHat,
	).total;
	const reclaimedTok = beforeTok - afterTok;
	if (reclaimedTok <= 0) {
		return null;
	}

	return {
		targetId,
		edit: {
			type: "context_edit",
			targetId,
			replacement: { content: kept },
		},
		reclaimedTok,
	};
}

export function planTurnBoundary(opts: {
	readonly entries: readonly ProjectedEntryLike[];
	readonly message: AssistantMessageLike;
	readonly epoch: number;
	readonly currentTok: number;
	readonly model?: ModelMetadataLike;
	readonly pressure?: number;
	readonly forcePruneThinking?: boolean;
	readonly telemetryState?: TelemetryState;
	readonly deltaTok?: number;
	readonly deltaChars?: number;
	readonly reprefillTokens?: number;
	readonly reprefillMs?: number;
	readonly cacheHitRatio?: number;
	readonly nlState?: NlWrapupState;
	readonly nowMs?: number;
	readonly sessionDeadlineSec?: number;
	readonly sessionStartMs?: number;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly extraAnchorPatterns?: readonly RegExp[];
	readonly skipDiskWrite?: boolean;
	readonly willContinue?: boolean;
	readonly assistMode?: "legacy" | "shadow" | "assist";
	readonly foldTruncatedThinking?: boolean;
	readonly turnFacts?: TurnFacts;
	readonly messageEntryId?: string;
}): TurnBoundaryPlan {
	const baseTelemetry = opts.telemetryState ?? initTelemetryState();
	const obs = observeTurnTelemetry(
		baseTelemetry,
		{
			currentTok: opts.currentTok,
			...(opts.deltaTok !== undefined ? { deltaTok: opts.deltaTok } : {}),
			...(opts.deltaChars !== undefined ? { deltaChars: opts.deltaChars } : {}),
			...(opts.reprefillTokens !== undefined
				? { reprefillTokens: opts.reprefillTokens }
				: {}),
			...(opts.reprefillMs !== undefined
				? { reprefillMs: opts.reprefillMs }
				: {}),
			...(opts.cacheHitRatio !== undefined
				? { cacheHitRatio: opts.cacheHitRatio }
				: {}),
		},
		opts.model,
		opts.pressure ?? 0.5,
		opts.forcePruneThinking === true,
	);

	const nowMs = opts.nowMs ?? Date.now();
	const wrapupDecision = evaluateNlWrapup({
		state: opts.nlState ?? { phase: "ACTIVE", incidentRecoveries: 0 },
		message: opts.message,
		nowMs,
		...(opts.sessionDeadlineSec !== undefined
			? { sessionDeadlineSec: opts.sessionDeadlineSec }
			: {}),
		...(opts.sessionStartMs !== undefined
			? { sessionStartMs: opts.sessionStartMs }
			: {}),
		...(opts.assistMode ? { assistMode: opts.assistMode } : {}),
		...(opts.turnFacts ? { turnFacts: opts.turnFacts } : {}),
	});

	let deadlineImminent = wrapupDecision.state.phase !== "ACTIVE";
	let remainingSec: number | undefined;
	if (
		opts.sessionDeadlineSec !== undefined &&
		Number.isFinite(opts.sessionDeadlineSec) &&
		opts.sessionDeadlineSec > 0 &&
		opts.sessionStartMs !== undefined &&
		Number.isFinite(opts.sessionStartMs)
	) {
		remainingSec =
			opts.sessionDeadlineSec - (nowMs - opts.sessionStartMs) / 1000;
		const estPostTok = Math.min(opts.currentTok, obs.band.targetLowTok);
		const estReprefillSec =
			(estPostTok * obs.band.state.prefillMsPerTokHat) / 1000;
		const guardWindowSec = Math.max(
			Math.min(180, opts.sessionDeadlineSec * 0.25),
			Math.min(opts.sessionDeadlineSec * 0.35, estReprefillSec * 2.5),
		);
		if (!deadlineImminent && remainingSec <= guardWindowSec) {
			deadlineImminent = true;
		}
	}
	const emergencyOverflow =
		obs.band.policy.contextWindow > 0 &&
		opts.currentTok / obs.band.policy.contextWindow >= 0.9;

	const shouldRunEpoch = opts.willContinue === true || wrapupDecision.continue;
	const compactionPlan =
		shouldRunEpoch && (!deadlineImminent || emergencyOverflow)
			? selectEpochActions({
					entries: opts.entries,
					epoch: opts.epoch,
					band: obs.band,
					reportedCtxTok: opts.currentTok,
					...(remainingSec !== undefined ? { remainingSec } : {}),
					emergencyOverflow,
					...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
					...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
					...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
					...(opts.flat !== undefined ? { flat: opts.flat } : {}),
					...(opts.extraAnchorPatterns
						? { extraAnchorPatterns: opts.extraAnchorPatterns }
						: {}),
					...(opts.skipDiskWrite !== undefined
						? { skipDiskWrite: opts.skipDiskWrite }
						: {}),
					...(opts.forcePruneThinking !== undefined
						? { forcePruneThinking: opts.forcePruneThinking }
						: {}),
				})
			: {
					triggered: false,
					epoch: opts.epoch,
					currentTok: opts.currentTok,
					projectedTok: opts.currentTok,
					reclaimableTok: 0,
					reclaimedTok: 0,
					edits: [],
					stateAnchorEntry: null,
					stateAnchor: null,
					evictedToolIds: [],
					strippedThinkIds: [],
					compactedPtrs: [],
					skipReason: (shouldRunEpoch
						? "deadline_imminent"
						: "turn_not_continuing") as EpochSkipReason,
				};

	const existingEditIds = new Set(compactionPlan.edits.map((e) => e.targetId));
	const failedTurnEdit = planFailedTurnEdit({
		enabled:
			opts.assistMode === "assist" && opts.foldTruncatedThinking === true,
		forcePruneThinking: opts.forcePruneThinking === true,
		allowPruneThinking: obs.band.allowPruneThinking,
		entries: opts.entries,
		messageEntryId: opts.messageEntryId ?? opts.turnFacts?.messageEntryId,
		message: opts.message,
		receiptStatus: wrapupDecision.step?.receipt.status,
		rhoHat: obs.band.state.rhoHat,
		existingEditTargetIds: existingEditIds,
		provenance: [
			opts.model?.provider ?? "",
			opts.model?.api ?? "",
			opts.model?.id ?? "",
		]
			.join(" ")
			.trim(),
	});

	const draftEntries: BoundaryDraftEntry[] = [];
	if (compactionPlan.triggered) {
		draftEntries.push(...compactionPlan.edits);
		if (compactionPlan.stateAnchorEntry) {
			draftEntries.push(compactionPlan.stateAnchorEntry);
		}
	}
	if (failedTurnEdit) {
		draftEntries.push(failedTurnEdit.edit);
	}
	if (wrapupDecision.entries.length > 0) {
		draftEntries.push(...wrapupDecision.entries);
	}

	const nextTelemetryState = compactionPlan.triggered
		? { ...obs.state, epochCount: obs.state.epochCount + 1 }
		: obs.state;

	return {
		telemetryState: nextTelemetryState,
		band: obs.band,
		occupancy: obs.occupancy,
		compactionPlan,
		wrapupDecision,
		draftEntries,
		continue: wrapupDecision.continue,
		...(failedTurnEdit ? { foldedFailedTurn: true } : {}),
	};
}
