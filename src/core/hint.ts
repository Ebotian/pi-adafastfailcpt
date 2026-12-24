// L0: Single-line wire hint dictionary, field whitelist, and complete-variant UTF-8 fitting.
// Zero internal module imports.

export const HINT_MAX_BYTES = 128;

export type HintCode =
	| "none"
	| "trunc_cm_marked"
	| "trunc_cm_unmarked"
	| "trunc_second"
	| "trunc_stop"
	| "trunc_write"
	| "exec_unknown"
	| "exec_partial"
	| "syntax_loc"
	| "repeat_fail"
	| "text_trunc"
	| "deadline"
	| "missing_arg";

export type RestrictedToolName =
	| ""
	| "codemode"
	| "write"
	| "edit"
	| "bash"
	| "read"
	| "grep"
	| "find"
	| "cm_pty";

export type PartialCause = "timeout" | "truncated" | "blocked" | "error";

export type RepeatKind = "error" | "unchanged" | "comment_spill";

export type SyntaxFixCode = "" | "unclosed_string" | "missing_brace" | "syntax";

export interface HintRawFields {
	readonly kind?: HintCode;
	readonly tool?: string;
	readonly partialCause?: PartialCause;
	readonly repeatKind?: RepeatKind;
	readonly finishedCount?: number;
	readonly failedIndex?: number;
	readonly savedCallIndex?: number;
	readonly remainingSec?: number;
	readonly line?: number;
	readonly col?: number;
	readonly fixCode?: string;
	readonly missingKey?: string;
	readonly hostAlreadyReportedNotRun?: boolean;
	readonly hostAlreadyGaveNextAction?: boolean;
	readonly freeBytes?: number;
	readonly separator?: string;
}

export interface EncodedHintFields {
	readonly kind: HintCode;
	readonly tool: RestrictedToolName;
	readonly partialCause: PartialCause | "";
	readonly repeatKind: RepeatKind | "";
	readonly finishedCount: number | undefined;
	readonly failedIndex: number | undefined;
	readonly savedCallIndex: number | undefined;
	readonly remainingSec: number | undefined;
	readonly line: number | undefined;
	readonly col: number | undefined;
	readonly fixCode: SyntaxFixCode;
	readonly missingKey: string;
	readonly hostAlreadyReportedNotRun: boolean;
	readonly hostAlreadyGaveNextAction: boolean;
	readonly freeBytes: number;
	readonly separator: string;
}

export interface FormattedHint {
	readonly code: HintCode;
	readonly text: string;
	readonly bytes: number;
	readonly serializedBytes: number;
	readonly omitted: boolean;
}

const VALID_KINDS = new Set<string>([
	"none",
	"trunc_cm_marked",
	"trunc_cm_unmarked",
	"trunc_second",
	"trunc_stop",
	"trunc_write",
	"exec_unknown",
	"exec_partial",
	"syntax_loc",
	"repeat_fail",
	"text_trunc",
	"deadline",
	"missing_arg",
]);

const VALID_TOOLS = new Set<string>([
	"codemode",
	"write",
	"edit",
	"bash",
	"read",
	"grep",
	"find",
	"cm_pty",
]);

const VALID_FIX_CODES = new Set<string>([
	"unclosed_string",
	"missing_brace",
	"syntax",
]);

const VALID_PARTIAL_CAUSES = new Set<string>([
	"timeout",
	"truncated",
	"blocked",
	"error",
]);

const VALID_REPEAT_KINDS = new Set<string>([
	"error",
	"unchanged",
	"comment_spill",
]);

export function encodeFields(raw: HintRawFields): EncodedHintFields {
	const kind: HintCode =
		typeof raw.kind === "string" && VALID_KINDS.has(raw.kind)
			? (raw.kind as HintCode)
			: "none";
	const tool: RestrictedToolName =
		typeof raw.tool === "string" && VALID_TOOLS.has(raw.tool)
			? (raw.tool as RestrictedToolName)
			: "";
	const partialCause: PartialCause | "" =
		typeof raw.partialCause === "string" &&
		VALID_PARTIAL_CAUSES.has(raw.partialCause)
			? (raw.partialCause as PartialCause)
			: "";
	const repeatKind: RepeatKind | "" =
		typeof raw.repeatKind === "string" && VALID_REPEAT_KINDS.has(raw.repeatKind)
			? (raw.repeatKind as RepeatKind)
			: "";

	let finishedCount: number | undefined;
	if (
		typeof raw.finishedCount === "number" &&
		Number.isFinite(raw.finishedCount)
	) {
		const t = Math.trunc(raw.finishedCount);
		if (t === raw.finishedCount && t >= 1 && t <= 999_999) finishedCount = t;
	}
	let failedIndex: number | undefined;
	if (typeof raw.failedIndex === "number" && Number.isFinite(raw.failedIndex)) {
		const t = Math.trunc(raw.failedIndex);
		if (t === raw.failedIndex && t >= 1 && t <= 999_999) failedIndex = t;
	}
	let savedCallIndex: number | undefined;
	if (
		typeof raw.savedCallIndex === "number" &&
		Number.isFinite(raw.savedCallIndex)
	) {
		const t = Math.trunc(raw.savedCallIndex);
		if (t === raw.savedCallIndex && t >= 1 && t <= 999_999) savedCallIndex = t;
	}
	let remainingSec: number | undefined;
	if (
		typeof raw.remainingSec === "number" &&
		Number.isFinite(raw.remainingSec)
	) {
		const t = Math.trunc(raw.remainingSec);
		if (t === raw.remainingSec && t >= 0 && t <= 999_999) remainingSec = t;
	}
	let line: number | undefined;
	if (typeof raw.line === "number" && Number.isFinite(raw.line)) {
		const t = Math.trunc(raw.line);
		if (t === raw.line && t >= 1 && t <= 999_999) line = t;
	}
	let col: number | undefined;
	if (typeof raw.col === "number" && Number.isFinite(raw.col)) {
		const t = Math.trunc(raw.col);
		if (t === raw.col && t >= 1 && t <= 999_999) col = t;
	}

	const fixCode: SyntaxFixCode =
		typeof raw.fixCode === "string" && VALID_FIX_CODES.has(raw.fixCode)
			? (raw.fixCode as SyntaxFixCode)
			: "";

	const rawMissingKey =
		typeof raw.missingKey === "string" ? raw.missingKey.trim() : "";
	const missingKey = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(rawMissingKey)
		? rawMissingKey
		: "";

	const freeBytes =
		typeof raw.freeBytes === "number" && Number.isFinite(raw.freeBytes)
			? Math.min(HINT_MAX_BYTES, Math.max(0, Math.trunc(raw.freeBytes)))
			: HINT_MAX_BYTES;

	const separator =
		typeof raw.separator === "string" && raw.separator === "\n" ? "\n" : "";

	return {
		kind,
		tool,
		partialCause,
		repeatKind,
		finishedCount,
		failedIndex,
		savedCallIndex,
		remainingSec,
		line,
		col,
		fixCode,
		missingKey,
		hostAlreadyReportedNotRun: raw.hostAlreadyReportedNotRun === true,
		hostAlreadyGaveNextAction: raw.hostAlreadyGaveNextAction === true,
		freeBytes,
		separator,
	};
}

export function fitHint(
	candidates: readonly string[],
	freeBytes: number,
	separator = "",
): string {
	const limit = Number.isFinite(freeBytes)
		? Math.min(HINT_MAX_BYTES, Math.max(0, Math.trunc(freeBytes)))
		: HINT_MAX_BYTES;
	if (limit <= 0) return "";
	const sep = separator === "\n" ? "\n" : "";
	const sepBytes = Buffer.byteLength(sep, "utf8");
	// Check at most k <= 3 complete single-line UTF-8 well-formed candidates.
	const bounded = candidates.slice(0, 3);
	for (const candidate of bounded) {
		if (typeof candidate !== "string" || candidate.length === 0) continue;
		// Reject control chars, newlines, or lone surrogates to enforce 1-line UTF-8 wire safety.
		let hasCtrl = false;
		for (let i = 0; i < candidate.length; i += 1) {
			const code = candidate.charCodeAt(i);
			if (code < 0x20 || code === 0x7f) {
				hasCtrl = true;
				break;
			}
		}
		if (hasCtrl) continue;
		if (
			typeof candidate.isWellFormed === "function" &&
			!candidate.isWellFormed()
		) {
			continue;
		}
		const msgBytes = Buffer.byteLength(candidate, "utf8");
		if (msgBytes <= HINT_MAX_BYTES && sepBytes + msgBytes <= limit) {
			return candidate;
		}
	}
	return "";
}

export function formatHint(raw: HintRawFields): FormattedHint {
	const f = encodeFields(raw);
	if (f.hostAlreadyGaveNextAction || f.kind === "none") {
		return {
			code: "none",
			text: "",
			bytes: 0,
			serializedBytes: 0,
			omitted: true,
		};
	}

	let variants: string[] = [];
	switch (f.kind) {
		case "trunc_cm_marked":
			variants = f.hostAlreadyReportedNotRun
				? [
						"One short check. Return its result. Skip long comments.",
						"Send one short call with code only. Skip long comments.",
					]
				: [
						"codemode not run. Send one short call with code only. Skip long comments.",
						"One short check. Return its result. Skip long comments.",
					];
			break;
		case "trunc_cm_unmarked":
			variants = f.hostAlreadyReportedNotRun
				? ["Send one short, self-contained code block."]
				: [
						"codemode not run. Send one short, self-contained code block.",
						"Send one short, self-contained code block.",
					];
			break;
		case "trunc_second":
			variants = f.hostAlreadyReportedNotRun
				? [
						"Keep only the first check and return its result.",
						"Still not run. Keep only the first check and return its result.",
					]
				: [
						"Still not run. Keep only the first check and return its result.",
						"Keep only the first check and return its result.",
					];
			break;
		case "trunc_stop":
			variants = [
				"No call ran. Stop retrying this script. Report the blocker.",
				"Stop retrying this script. Report the blocker.",
			];
			break;
		case "trunc_write": {
			const writeTool = f.tool === "edit" ? "edit" : "write";
			variants = f.hostAlreadyReportedNotRun
				? ["Send one smaller edit to the target."]
				: [
						`${writeTool} not run. Send one smaller edit to the target.`,
						"Send one smaller edit to the target.",
					];
			break;
		}
		case "exec_unknown":
			variants = [
				"Execution unknown. Check the last result before retrying.",
				"Check the last result before retrying.",
			];
			break;
		case "exec_partial":
			if (
				f.finishedCount !== undefined &&
				f.failedIndex !== undefined &&
				f.failedIndex > f.finishedCount
			) {
				if (f.partialCause === "truncated") {
					variants = [
						`${f.finishedCount} calls finished. Call ${f.failedIndex} not run. Keep results 1-${f.finishedCount}. Check call ${f.failedIndex} only.`,
						`Check call ${f.failedIndex} only.`,
					];
				} else if (f.partialCause === "blocked") {
					variants = [
						`${f.finishedCount} calls finished. Call ${f.failedIndex} blocked. Keep results 1-${f.finishedCount}. Fix call ${f.failedIndex} only.`,
						`Fix call ${f.failedIndex} only.`,
					];
				} else if (f.partialCause === "error") {
					variants = [
						`${f.finishedCount} calls finished. Call ${f.failedIndex} failed. Keep results 1-${f.finishedCount}. Check call ${f.failedIndex} only.`,
						`Check call ${f.failedIndex} only.`,
					];
				} else {
					variants = [
						`${f.finishedCount} calls finished. Call ${f.failedIndex} timed out. Keep results 1-${f.finishedCount}. Check call ${f.failedIndex} only.`,
						`Check call ${f.failedIndex} only.`,
					];
				}
			} else {
				variants = [
					"Partial execution. Check only the unfinished call before retrying.",
					"Check only the unfinished call before retrying.",
				];
			}
			break;
		case "syntax_loc":
			if (f.line !== undefined && f.col !== undefined) {
				const action =
					f.fixCode === "unclosed_string"
						? `Close the string on line ${f.line}.`
						: f.fixCode === "missing_brace"
							? `Close the brace on line ${f.line}.`
							: `Fix syntax on line ${f.line}.`;
				variants = [`Parse failed at ${f.line}:${f.col}. ${action}`, action];
			} else {
				return {
					code: "none",
					text: "",
					bytes: 0,
					serializedBytes: 0,
					omitted: true,
				};
			}
			break;
		case "repeat_fail":
			if (f.repeatKind === "unchanged") {
				variants = [
					"Same output twice. Change one input or pivot approach.",
					"Change one input or pivot approach.",
				];
			} else if (f.repeatKind === "comment_spill") {
				variants = [
					"Budget hit with mostly comments. Send one short code probe.",
					"Send one short code probe.",
				];
			} else {
				variants = [
					"Same error twice. Change one input and check the result.",
					"Change one input and check the result.",
				];
			}
			break;
		case "text_trunc":
			variants = [
				"Continue from the last complete sentence. Skip the recap.",
				"Continue from the last complete sentence.",
			];
			break;
		case "deadline": {
			const sec = f.remainingSec ?? 0;
			if (f.savedCallIndex !== undefined) {
				variants = [
					`${sec}s left. Use the saved result from call ${f.savedCallIndex}. Finish now.`,
					`${sec}s left. Finish now.`,
				];
			} else {
				variants = [
					`${sec}s left. Use verified results. Finish now.`,
					`${sec}s left. Finish now.`,
				];
			}
			break;
		}
		case "missing_arg": {
			const tName = f.tool || "tool";
			if (f.missingKey) {
				variants = [
					`${tName} missing required ${f.missingKey}. Resend with ${f.missingKey}.`,
					`Resend with ${f.missingKey}.`,
				];
			} else {
				variants = [
					`${tName} missing required args. Resend with required fields.`,
					"Resend with required fields.",
				];
			}
			break;
		}
	}

	const chosen = fitHint(variants, f.freeBytes, f.separator);
	if (!chosen) {
		return {
			code: "none",
			text: "",
			bytes: 0,
			serializedBytes: 0,
			omitted: true,
		};
	}
	const bytes = Buffer.byteLength(chosen, "utf8");
	const sepBytes = f.separator ? Buffer.byteLength(f.separator, "utf8") : 0;
	return {
		code: f.kind,
		text: chosen,
		bytes,
		serializedBytes: bytes + sepBytes,
		omitted: false,
	};
}
