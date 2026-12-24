// L2: Fast-timescale continuous Pass-by-Pointer admission filter operating at zero KV re-prefill cost.
// Module deps: mod.config, mod.entropy, mod.spill ONLY.

import {
	B_0,
	B_CAP,
	B_MIN,
	type CtxPolicy,
	clampUnit,
	deriveCtxPolicy,
	deriveFailFastPolicy,
	type FailFastPolicy,
	type HardCaps,
	type ModelCompatMetadata,
	type ModelCostMetadata,
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	resolveRuntimeConfig,
	sigmoid,
	W_REF,
} from "../core/config.ts";
import {
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	extractGenericAnchors,
	foldLowEntropyText,
	sliceUtf8HeadTail,
} from "../core/entropy.ts";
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
	type SpillPaths,
	type SpillStatus,
	sanitizeToken,
	verifyExistingSpillReadable,
} from "../core/spill.ts";

export {
	atomicSpillBytes,
	B_0,
	B_CAP,
	B_MIN,
	buildCtxPtrRecord,
	CTX_PTR_MARKER,
	type CtxPolicy,
	type CtxPtrRecord,
	clampUnit,
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	deriveCtxPolicy,
	deriveFailFastPolicy,
	extractGenericAnchors,
	type FailFastPolicy,
	fitCtxPtrHeader,
	foldLowEntropyText,
	getDefaultSpillDir,
	type HardCaps,
	type ModelCompatMetadata,
	type ModelCostMetadata,
	type ModelMetadataLike,
	type RuntimeConfig,
	type RuntimeConfigInput,
	readSpillTextIfReadable,
	readTailTextIfReadable,
	removeSpillFile,
	resolveRuntimeConfig,
	resolveSpillPaths,
	type SpillPaths,
	type SpillStatus,
	sanitizeToken,
	sigmoid,
	sliceUtf8HeadTail,
	verifyExistingSpillReadable,
	W_REF,
};

export const B_DEREF = 32_768;

const LOW_GZ_THRESHOLD = 0.25;
const LOW_UNIQ_THRESHOLD = 0.45;
const SLICE_SEP = "\n---slice---\n";
const CM_OUT_PTR_RX = /[^\s"';|&<>)]*\/\.cm-out\/[^\s"';|&<>)]+\.(?:log|json)/g;
const TRANSFORM_FILTER_BIN_RX =
	/(?:^|[;&|]\s*|\s+)(?:rg|grep|egrep|fgrep|sed|awk|head|tail|cut|jq|python3?|bun|node)(?:\s|$)/i;
const READ_DEREF_BIN_RX =
	/^(?:cat|head|tail|rg|grep|egrep|fgrep|sed|awk|cut|jq|less|more|nl|wc|python3?|bun|node|bat|xxd|hexdump|strings)$/i;
const NON_DEREF_BIN_RX =
	/^(?:echo|printf|mv|rm|touch|mkdir|ln|chmod|chown|tee)$/i;

export function measureTextView(parts: readonly string[]): number {
	if (parts.length === 0) return 0;
	let total = parts.length - 1;
	for (const p of parts) {
		total += Buffer.byteLength(p, "utf8");
	}
	return total;
}

export function allocateRuns(opts: {
	readonly sizes: readonly number[];
	readonly budgetBytes: number;
	readonly fixedReserveBytes?: number;
	readonly separatorCount?: number;
}): {
	readonly feasible: boolean;
	readonly shares: readonly number[];
	readonly remainingBytes: number;
} {
	const reserve = Math.max(0, Math.floor(opts.fixedReserveBytes ?? 0));
	const seps =
		opts.separatorCount !== undefined
			? Math.max(0, Math.floor(opts.separatorCount))
			: measureTextView(Array.from({ length: opts.sizes.length }, () => ""));
	const net = Math.floor(opts.budgetBytes) - reserve - seps;
	if (opts.sizes.length === 0) {
		return {
			feasible: net >= 0,
			shares: [],
			remainingBytes: net,
		};
	}
	if (net < 0) {
		return {
			feasible: false,
			shares: opts.sizes.map(() => 0),
			remainingBytes: net,
		};
	}
	const shares = new Array<number>(opts.sizes.length).fill(0);
	const ordered = opts.sizes
		.map((size, idx) => ({ size: Math.max(0, Math.floor(size)), idx }))
		.sort((a, b) => a.size - b.size || a.idx - b.idx);
	let remaining = net;
	for (let k = 0; k < ordered.length; k += 1) {
		const item = ordered[k];
		if (!item) continue;
		const fair = Math.floor(remaining / (ordered.length - k));
		const alloc = Math.min(item.size, fair);
		shares[item.idx] = alloc;
		remaining -= alloc;
	}
	return {
		feasible: net >= 0,
		shares,
		remainingBytes: remaining,
	};
}

function normalizeDirPrefix(dir?: string): string | null {
	const trimmed = dir?.trim().replace(/\/+$/, "");
	return trimmed && trimmed.length > 0 ? trimmed : null;
}

function stripQuotes(token: string): string {
	return token.replace(/^["'`]+|["'`]+$/g, "");
}

function extractSpillDerefInfo(
	cmdSig?: string,
	displayDir?: string,
	spillDir?: string,
): { readonly sourcePtr: string; readonly isTransformed: boolean } | null {
	const sig = cmdSig?.trim();
	if (!sig) return null;

	const prefixes = [
		normalizeDirPrefix(displayDir),
		normalizeDirPrefix(spillDir),
	].filter((p): p is string => p !== null);

	const matchesCandidate = (rawToken: string): string | null => {
		const tok = stripQuotes(rawToken).replace(/[,;)]+$/, "");
		if (!tok) return null;
		for (const prefix of prefixes) {
			if (tok.startsWith(`${prefix}/`)) return tok;
		}
		CM_OUT_PTR_RX.lastIndex = 0;
		const m = CM_OUT_PTR_RX.exec(tok);
		return m?.[0] ?? null;
	};

	const isPureOutputRedirect = (startIdx: number): boolean => {
		const before = sig.slice(0, startIdx);
		if (/(?:^|[\s\d])>>?\s*["'`]?$/.test(before)) return true;
		if (/(?:^|\s)(?:-o|--output|--out)(?:=|\s+)["'`]?$/.test(before)) {
			return true;
		}
		if (/(?:^|[|;&]\s*)tee\s+[^|;&]*$/i.test(before)) return true;
		return false;
	};

	const tokens: Array<{ raw: string; idx: number }> = [];
	const tokenRx = /(?:"[^"]*"|'[^']*'|\S+)/g;
	for (const match of sig.matchAll(tokenRx)) {
		if (match[0]) {
			tokens.push({ raw: match[0], idx: match.index ?? 0 });
		}
	}
	const firstBinRaw = tokens[0] ? stripQuotes(tokens[0].raw) : "";
	const firstBin = (firstBinRaw.split("/").pop() ?? firstBinRaw).toLowerCase();

	const strippedSig = stripQuotes(sig);
	const isDirectPath = matchesCandidate(sig) === strippedSig;

	if (!isDirectPath) {
		if (NON_DEREF_BIN_RX.test(firstBin)) {
			return null;
		}
		if (firstBin === "cp") {
			// In `cp src dst`, reject if pointer only appears as destination.
			const lastTok = tokens[tokens.length - 1];
			const lastHit = lastTok ? matchesCandidate(lastTok.raw) : null;
			const nonLastHit = tokens
				.slice(1, -1)
				.some((t) => matchesCandidate(t.raw) !== null);
			if (lastHit && !nonLastHit) return null;
		}
		if (!READ_DEREF_BIN_RX.test(firstBin)) {
			return null;
		}
	}

	let sourcePtr: string | null = null;
	for (const tok of tokens) {
		if (isPureOutputRedirect(tok.idx)) continue;
		const hit = matchesCandidate(tok.raw);
		if (hit) {
			sourcePtr = hit;
			break;
		}
	}
	if (!sourcePtr) return null;

	const isDirectReadPath = strippedSig === sourcePtr;
	const hasPipe = sig.includes("|");
	const escapedPtr = sourcePtr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const isDirectCat = new RegExp(
		`^cat\\s+(?:--\\s+)?["']?${escapedPtr}["']?$`,
	).test(sig);
	const isTransformed =
		!isDirectReadPath &&
		!isDirectCat &&
		(hasPipe || TRANSFORM_FILTER_BIN_RX.test(sig));

	return { sourcePtr, isTransformed };
}

export function isSpillDerefCommand(
	cmdSig?: string,
	displayDir?: string,
	spillDir?: string,
): boolean {
	return extractSpillDerefInfo(cmdSig, displayDir, spillDir) !== null;
}

export function sliceDerefView(opts: {
	readonly rawText: string;
	readonly rawBytes: number;
	readonly sourcePtr: string;
	readonly isTransformed: boolean;
	readonly maxBytes?: number;
}): string {
	const cap =
		opts.maxBytes === undefined || !Number.isFinite(opts.maxBytes)
			? B_DEREF
			: Math.trunc(opts.maxBytes);
	if (cap <= 0) {
		return "";
	}
	const banner = opts.isTransformed
		? `\n...[deref_transformed_preview ${opts.rawBytes}B > ${cap}B: transformed command output (not raw file offsets) — narrow filter on ${opts.sourcePtr}]...\n`
		: `\n...[deref_raw_slice ${opts.rawBytes}B > ${cap}B: read specific byte/line ranges from ${opts.sourcePtr}]...\n`;
	const sliced = buildInlineDigest(opts.rawText, cap, banner, false);
	if (Buffer.byteLength(sliced, "utf8") <= cap) {
		return sliced;
	}
	return buildInlineDigest(sliced, cap, "\n...\n", false);
}

export interface AdmitToolInput {
	readonly rawText: string;
	readonly turnIndex: number;
	readonly callId: string;
	readonly policy: CtxPolicy;
	readonly occupancy: number;
	readonly rhoHat?: number;
	readonly parentToolCallId?: string;
	readonly exitCode?: number;
	readonly cmdSig?: string;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly extraAnchorPatterns?: readonly RegExp[];
	readonly extraErrorRx?: RegExp;
	readonly errorByteRange?: { readonly start: number; readonly end: number };
	readonly autoDetectErrorRange?: boolean;
	readonly skipDiskWrite?: boolean;
}

export interface AdmitToolOutput {
	readonly spilled: boolean;
	readonly modified: boolean;
	readonly folded: boolean;
	readonly bypassed: boolean;
	readonly text: string;
	readonly ctxPtr: CtxPtrRecord | null;
	readonly writtenHostPath: string | null;
	readonly spillFailed?: boolean;
	readonly spillError?: string;
	readonly budgetBytes: number;
	readonly effectiveEntropy: number;
	readonly gzRatio: number;
	readonly uniqLineRatio: number;
	readonly kv_reprefill_tok: 0;
}

export function shouldBypassNested(parentToolCallId?: string): boolean {
	return parentToolCallId !== undefined && parentToolCallId.trim().length > 0;
}

export function computeAdmitBudget(
	policy: CtxPolicy,
	occupancy: number,
	effectiveEntropy: number,
): number {
	const u = clampUnit(occupancy);
	const h = Math.min(
		1,
		Math.max(0.05, Number.isFinite(effectiveEntropy) ? effectiveEntropy : 1),
	);
	const occFactor = sigmoid((policy.u0 - u) / Math.max(0.01, policy.tauU));
	const raw = B_MIN + (policy.bMax - B_MIN) * occFactor * h ** policy.gamma;
	return Math.round(Math.min(B_CAP, Math.max(B_MIN, raw)));
}

export function buildInlineDigest(
	rawText: string,
	maxBytes: number,
	separator: string,
	shouldFold: boolean,
	extraErrorRx?: RegExp,
): string {
	if (maxBytes <= 0) return "";
	if (shouldFold) {
		return foldLowEntropyText(rawText, maxBytes, separator, extraErrorRx);
	}
	return sliceUtf8HeadTail(rawText, maxBytes, separator);
}

export function collectOutputAnchors(
	rawText: string,
	maxAnchors = 12,
	extraPatterns: readonly RegExp[] = [],
): string[] {
	return extractGenericAnchors(rawText, maxAnchors, extraPatterns);
}

const MID_LOG_ERROR_SCAN_MAX = 524_288;
const MID_LOG_ERROR_RX =
	/(?:^|\n)[^\n]{0,200}(?:Traceback \(most recent call last\)|(?:Syntax|Type|Reference|Value|Key|Attribute|Runtime|Assertion|Import|ModuleNotFound|Permission|FileNotFound|ConnectionRefused|Timeout|OSError|EOFError)Error:|Segmentation fault|SIGSEGV|SIGABRT|FATAL|PANIC|Assertion failed|error\[E\d+\]|"timed_out"\s*:\s*true)[^\n]*/;

function detectMidLogErrorByteRange(
	rawText: string,
	budgetBytes: number,
): { readonly start: number; readonly end: number } | undefined {
	const rawBuf = Buffer.from(rawText, "utf8");
	if (rawBuf.length <= budgetBytes) return undefined;
	const headSkip = Math.floor(budgetBytes * 0.45);
	const tailKeep = Math.floor(budgetBytes * 0.25);
	const midEnd = rawBuf.length - tailKeep;
	if (midEnd <= headSkip) return undefined;

	let scanStart = headSkip;
	while (scanStart < midEnd && ((rawBuf[scanStart] ?? 0) & 0xc0) === 0x80) {
		scanStart += 1;
	}
	let scanEnd = Math.min(midEnd, scanStart + MID_LOG_ERROR_SCAN_MAX);
	if (scanEnd < rawBuf.length) {
		let lead = scanEnd;
		let cont = 0;
		while (
			lead > scanStart &&
			cont < 3 &&
			((rawBuf[lead - 1] ?? 0) & 0xc0) === 0x80
		) {
			lead -= 1;
			cont += 1;
		}
		if (lead > scanStart && lead < scanEnd) {
			const leadByte = rawBuf[lead - 1] ?? 0;
			const expectedLen =
				(leadByte & 0xe0) === 0xc0
					? 2
					: (leadByte & 0xf0) === 0xe0
						? 3
						: (leadByte & 0xf8) === 0xf0
							? 4
							: 1;
			if (scanEnd - (lead - 1) < expectedLen) {
				scanEnd = lead - 1;
			}
		} else if (scanEnd > scanStart) {
			const lastByte = rawBuf[scanEnd - 1] ?? 0;
			if ((lastByte & 0x80) !== 0 && (lastByte & 0xc0) !== 0x80) {
				scanEnd -= 1;
			}
		}
	}
	if (scanEnd <= scanStart) return undefined;

	const midStr = rawBuf.subarray(scanStart, scanEnd).toString("utf8");
	const m = MID_LOG_ERROR_RX.exec(midStr);
	if (!m || m.index === undefined) return undefined;
	const rawMatch = m[0];
	const matchRelOffset = rawMatch.startsWith("\n") ? 1 : 0;
	const cleanMatch = rawMatch.slice(matchRelOffset);
	if (cleanMatch.length === 0) return undefined;
	const bytePrefix = Buffer.byteLength(
		midStr.slice(0, m.index + matchRelOffset),
		"utf8",
	);
	const byteLen = Buffer.byteLength(cleanMatch, "utf8");
	const start = scanStart + bytePrefix;
	const end = Math.min(rawBuf.length, start + byteLen);
	if (start < 0 || end < start || end > rawBuf.length) return undefined;
	return { start, end };
}

export function assembleSpillView(opts: {
	readonly headerLine: string;
	readonly rawText: string;
	readonly ptr: string;
	readonly rawBytes: number;
	readonly budgetBytes: number;
	readonly shouldFold: boolean;
	readonly extraPatterns?: readonly RegExp[];
	readonly extraErrorRx?: RegExp;
	readonly errorByteRange?: { readonly start: number; readonly end: number };
}): string {
	const headerBytes = Buffer.byteLength(opts.headerLine, "utf8");
	const sepBytes = Buffer.byteLength(SLICE_SEP, "utf8");
	const remainingBudget = opts.budgetBytes - headerBytes - sepBytes;
	if (remainingBudget <= 0) {
		return opts.headerLine;
	}
	const omitBanner = `\n...[spilled ${opts.rawBytes}B -> ${opts.ptr}]...\n`;

	const er = opts.errorByteRange;
	if (
		er &&
		Number.isInteger(er.start) &&
		Number.isInteger(er.end) &&
		er.start >= 0 &&
		er.end >= er.start &&
		remainingBudget >= 256
	) {
		const rawBuf = Buffer.from(opts.rawText, "utf8");
		if (er.end <= rawBuf.length && rawBuf.length > remainingBudget) {
			const omitBytes = Buffer.byteLength(omitBanner, "utf8");
			const baseAvail = remainingBudget - omitBytes;
			const baseHead = Math.floor(baseAvail * 0.65);
			const baseTail = baseAvail - baseHead;
			const errBanner = "\n...[error_context]...\n";
			const errBannerBytes = Buffer.byteLength(errBanner, "utf8");
			const maxBlockBytes = Math.min(
				384,
				Math.max(0, Math.min(baseHead - 32, baseTail - 32) * 2),
			);
			const maxSnippetBytes = maxBlockBytes - errBannerBytes;

			if (maxSnippetBytes >= 24) {
				let errLineStart = Math.min(er.start, rawBuf.length);
				while (errLineStart > 0 && rawBuf[errLineStart - 1] !== 0x0a) {
					errLineStart -= 1;
				}
				let winStart = errLineStart;
				if (winStart > 0) {
					winStart -= 1;
					while (winStart > 0 && rawBuf[winStart - 1] !== 0x0a) {
						winStart -= 1;
					}
				}
				let errLineEnd = Math.min(er.end, rawBuf.length);
				while (errLineEnd < rawBuf.length && rawBuf[errLineEnd] !== 0x0a) {
					errLineEnd += 1;
				}
				let winEnd = errLineEnd;
				if (winEnd < rawBuf.length) {
					winEnd += 1;
					while (winEnd < rawBuf.length && rawBuf[winEnd] !== 0x0a) {
						winEnd += 1;
					}
				}

				const prelimYield = Math.floor(maxBlockBytes / 2);
				const prelimHeadLimit = Math.max(0, baseHead - prelimYield);
				const prelimTailLimit = Math.max(
					0,
					baseTail - (maxBlockBytes - prelimYield),
				);
				const tailBound = Math.max(0, rawBuf.length - prelimTailLimit);

				// Deduplicate lines that already fall inside head or tail preview windows.
				if (winStart < prelimHeadLimit) {
					let nextLine = winStart;
					while (nextLine < winEnd && nextLine < prelimHeadLimit) {
						while (nextLine < winEnd && rawBuf[nextLine] !== 0x0a) {
							nextLine += 1;
						}
						if (nextLine < winEnd && rawBuf[nextLine] === 0x0a) {
							nextLine += 1;
						}
					}
					winStart = nextLine;
				}
				if (winEnd > tailBound) {
					let prevLine = winEnd;
					while (prevLine > winStart && prevLine > tailBound) {
						prevLine -= 1;
						while (prevLine > winStart && rawBuf[prevLine - 1] !== 0x0a) {
							prevLine -= 1;
						}
						if (prevLine > winStart && rawBuf[prevLine - 1] === 0x0a) {
							prevLine -= 1;
						}
					}
					winEnd = prevLine;
				}

				if (winStart < winEnd) {
					while (
						winStart < winEnd &&
						((rawBuf[winStart] ?? 0) & 0xc0) === 0x80
					) {
						winStart += 1;
					}
					while (winEnd > winStart && ((rawBuf[winEnd] ?? 0) & 0xc0) === 0x80) {
						winEnd -= 1;
					}
					let snippetText = rawBuf.subarray(winStart, winEnd).toString("utf8");
					if (Buffer.byteLength(snippetText, "utf8") > maxSnippetBytes) {
						snippetText = sliceUtf8HeadTail(
							snippetText,
							maxSnippetBytes,
							"\n...\n",
							0.65,
						);
					}
					const actualBlockBytes =
						errBannerBytes + Buffer.byteLength(snippetText, "utf8");
					if (snippetText.length > 0 && actualBlockBytes <= maxBlockBytes) {
						const headYield = Math.floor(actualBlockBytes / 2);
						const tailYield = actualBlockBytes - headYield;
						const headBudget = Math.max(0, baseHead - headYield);
						const tailBudget = Math.max(0, baseTail - tailYield);
						let headEnd = Math.min(rawBuf.length, headBudget);
						while (headEnd > 0 && ((rawBuf[headEnd] ?? 0) & 0xc0) === 0x80) {
							headEnd -= 1;
						}
						let tailStart = Math.max(0, rawBuf.length - tailBudget);
						while (
							tailStart < rawBuf.length &&
							((rawBuf[tailStart] ?? 0) & 0xc0) === 0x80
						) {
							tailStart += 1;
						}
						const headStr = rawBuf.subarray(0, headEnd).toString("utf8");
						const tailStr = rawBuf.subarray(tailStart).toString("utf8");
						const candidate = `${opts.headerLine}${SLICE_SEP}${headStr}${errBanner}${snippetText}${omitBanner}${tailStr}`;
						if (Buffer.byteLength(candidate, "utf8") <= opts.budgetBytes) {
							return candidate;
						}
					}
				}
			}
		}
	}

	let digest = buildInlineDigest(
		opts.rawText,
		remainingBudget,
		omitBanner,
		opts.shouldFold,
		opts.extraErrorRx,
	);
	if (Buffer.byteLength(digest, "utf8") > remainingBudget) {
		digest = sliceUtf8HeadTail(digest, remainingBudget, "\n...\n");
		if (Buffer.byteLength(digest, "utf8") > remainingBudget) {
			digest = sliceUtf8HeadTail(digest, remainingBudget, "");
		}
	}
	return `${opts.headerLine}${SLICE_SEP}${digest}`;
}

export function admitToolOutput(input: AdmitToolInput): AdmitToolOutput {
	if (shouldBypassNested(input.parentToolCallId)) {
		return {
			spilled: false,
			modified: false,
			folded: false,
			bypassed: true,
			text: input.rawText,
			ctxPtr: null,
			writtenHostPath: null,
			budgetBytes: input.policy.bMax,
			effectiveEntropy: 1,
			gzRatio: 1,
			uniqLineRatio: 1,
			kv_reprefill_tok: 0,
		};
	}

	const rawBuf = Buffer.from(input.rawText, "utf8");
	const derefInfo = extractSpillDerefInfo(
		input.cmdSig,
		input.displayDir,
		input.spillDir,
	);
	if (derefInfo) {
		if (rawBuf.length <= B_DEREF) {
			return {
				spilled: false,
				modified: false,
				folded: false,
				bypassed: false,
				text: input.rawText,
				ctxPtr: null,
				writtenHostPath: null,
				budgetBytes: B_DEREF,
				effectiveEntropy: 1,
				gzRatio: 1,
				uniqLineRatio: 1,
				kv_reprefill_tok: 0,
			};
		}
		return {
			spilled: false,
			modified: true,
			folded: false,
			bypassed: false,
			text: sliceDerefView({
				rawText: input.rawText,
				rawBytes: rawBuf.length,
				sourcePtr: derefInfo.sourcePtr,
				isTransformed: derefInfo.isTransformed,
				maxBytes: B_DEREF,
			}),
			ctxPtr: null,
			writtenHostPath: null,
			budgetBytes: B_DEREF,
			effectiveEntropy: 1,
			gzRatio: 1,
			uniqLineRatio: 1,
			kv_reprefill_tok: 0,
		};
	}

	if (rawBuf.length <= B_MIN) {
		return {
			spilled: false,
			modified: false,
			folded: false,
			bypassed: false,
			text: input.rawText,
			ctxPtr: null,
			writtenHostPath: null,
			budgetBytes: B_MIN,
			effectiveEntropy: 1,
			gzRatio: 1,
			uniqLineRatio: 1,
			kv_reprefill_tok: 0,
		};
	}

	const gzRatio = computeGzRatio(rawBuf);
	const uniqLineRatio = computeUniqLineRatio(input.rawText);
	const effectiveEntropy = computeEffectiveEntropy(gzRatio, uniqLineRatio);
	const budgetBytes = computeAdmitBudget(
		input.policy,
		input.occupancy,
		effectiveEntropy,
	);

	if (rawBuf.length <= budgetBytes) {
		return {
			spilled: false,
			modified: false,
			folded: false,
			bypassed: false,
			text: input.rawText,
			ctxPtr: null,
			writtenHostPath: null,
			budgetBytes,
			effectiveEntropy,
			gzRatio,
			uniqLineRatio,
			kv_reprefill_tok: 0,
		};
	}

	const rho =
		input.rhoHat !== undefined &&
		Number.isFinite(input.rhoHat) &&
		input.rhoHat > 0
			? input.rhoHat
			: 0.42;
	const anchors = collectOutputAnchors(
		input.rawText,
		12,
		input.extraAnchorPatterns ?? [],
	);
	const { record, writtenHostPath, status, error } = buildCtxPtrRecord({
		rawData: rawBuf,
		turnIndex: input.turnIndex,
		callId: input.callId,
		...(input.spillDir ? { spillDir: input.spillDir } : {}),
		...(input.displayDir ? { displayDir: input.displayDir } : {}),
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		...(input.flat !== undefined ? { flat: input.flat } : {}),
		estTok: Math.ceil(input.rawText.length * rho),
		gzRatio,
		uniqLineRatio,
		entropy: effectiveEntropy,
		exitCode: input.exitCode ?? 0,
		...(input.cmdSig ? { cmdSig: input.cmdSig } : {}),
		anchors,
		...(input.skipDiskWrite !== undefined
			? { skipDiskWrite: input.skipDiskWrite }
			: {}),
	});

	if (status === "failed") {
		return {
			spilled: false,
			modified: false,
			folded: false,
			bypassed: false,
			text: input.rawText,
			ctxPtr: null,
			writtenHostPath: null,
			spillFailed: true,
			...(error ? { spillError: error } : {}),
			budgetBytes,
			effectiveEntropy,
			gzRatio,
			uniqLineRatio,
			kv_reprefill_tok: 0,
		};
	}

	const sepBytes = Buffer.byteLength(SLICE_SEP, "utf8");
	const fitted =
		fitCtxPtrHeader(record, Math.max(0, budgetBytes - sepBytes - 128)) ??
		fitCtxPtrHeader(record, budgetBytes);
	if (!fitted) {
		removeSpillFile(writtenHostPath);
		return {
			spilled: false,
			modified: false,
			folded: false,
			bypassed: false,
			text: input.rawText,
			ctxPtr: null,
			writtenHostPath: null,
			spillFailed: true,
			spillError: "ctx_ptr header exceeds budgetBytes",
			budgetBytes,
			effectiveEntropy,
			gzRatio,
			uniqLineRatio,
			kv_reprefill_tok: 0,
		};
	}

	const shouldFold =
		gzRatio < LOW_GZ_THRESHOLD || uniqLineRatio < LOW_UNIQ_THRESHOLD;
	const effectiveErrorRange =
		input.errorByteRange ??
		(input.autoDetectErrorRange === true && !shouldFold
			? detectMidLogErrorByteRange(input.rawText, budgetBytes)
			: undefined);
	const text = assembleSpillView({
		headerLine: fitted.headerLine,
		rawText: input.rawText,
		ptr: fitted.record.ptr,
		rawBytes: rawBuf.length,
		budgetBytes,
		shouldFold,
		...(input.extraAnchorPatterns
			? { extraPatterns: input.extraAnchorPatterns }
			: {}),
		...(input.extraErrorRx ? { extraErrorRx: input.extraErrorRx } : {}),
		...(effectiveErrorRange ? { errorByteRange: effectiveErrorRange } : {}),
	});

	return {
		spilled: true,
		modified: true,
		folded: shouldFold,
		bypassed: false,
		text,
		ctxPtr: fitted.record,
		writtenHostPath,
		budgetBytes,
		effectiveEntropy,
		gzRatio,
		uniqLineRatio,
		kv_reprefill_tok: 0,
	};
}

export interface ToolContentBlockLike {
	readonly type: string;
	readonly text?: string;
	readonly [key: string]: unknown;
}

export interface AdmitMixedToolInput {
	readonly blocks: readonly ToolContentBlockLike[];
	readonly turnIndex: number;
	readonly callId: string;
	readonly policy: CtxPolicy;
	readonly occupancy: number;
	readonly rhoHat?: number;
	readonly parentToolCallId?: string;
	readonly exitCode?: number;
	readonly cmdSig?: string;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly extraAnchorPatterns?: readonly RegExp[];
	readonly extraErrorRx?: RegExp;
	readonly errorByteRange?: { readonly start: number; readonly end: number };
	readonly autoDetectErrorRange?: boolean;
	readonly skipDiskWrite?: boolean;
}

export interface AdmitMixedToolOutput {
	readonly spilled: boolean;
	readonly modified: boolean;
	readonly bypassed: boolean;
	readonly spillFailed?: boolean;
	readonly spillError?: string;
	readonly blocks: readonly Record<string, unknown>[];
	readonly writtenHostPaths: readonly string[];
	readonly budgetBytes: number;
	readonly kv_reprefill_tok: 0;
}

const MULTI_RUN_STUB = "[see ctx_ptr above]";
const CAPTION_MAX_BYTES = 256;

function isImageAdjacentShortCaption(
	blocks: readonly ToolContentBlockLike[],
	idx: number,
): boolean {
	const cur = blocks[idx];
	if (cur?.type !== "text" || typeof cur.text !== "string") return false;
	if (cur.text.trim().length === 0) return false;
	if (Buffer.byteLength(cur.text, "utf8") > CAPTION_MAX_BYTES) return false;
	const prevIsNonText = idx > 0 && blocks[idx - 1]?.type !== "text";
	const nextIsNonText =
		idx + 1 < blocks.length && blocks[idx + 1]?.type !== "text";
	return prevIsNonText || nextIsNonText;
}

export function admitMixedToolBlocks(
	input: AdmitMixedToolInput,
): AdmitMixedToolOutput {
	if (shouldBypassNested(input.parentToolCallId)) {
		return {
			spilled: false,
			modified: false,
			bypassed: true,
			blocks: input.blocks.map((b) => ({ ...b })),
			writtenHostPaths: [],
			budgetBytes: input.policy.bMax,
			kv_reprefill_tok: 0,
		};
	}

	interface TextRun {
		readonly startIdx: number;
		readonly endIdx: number;
		readonly blocks: ToolContentBlockLike[];
		readonly joinedText: string;
		readonly rawBytes: number;
		readonly isCaption: boolean;
	}

	const runs: TextRun[] = [];
	let i = 0;
	while (i < input.blocks.length) {
		const b = input.blocks[i];
		if (b?.type === "text" && typeof b.text === "string") {
			if (isImageAdjacentShortCaption(input.blocks, i)) {
				const rawBytes = Buffer.byteLength(b.text, "utf8");
				runs.push({
					startIdx: i,
					endIdx: i,
					blocks: [b],
					joinedText: b.text,
					rawBytes,
					isCaption: true,
				});
				i += 1;
				continue;
			}
			const startIdx = i;
			const runBlocks: ToolContentBlockLike[] = [];
			const parts: string[] = [];
			while (i < input.blocks.length) {
				const cur = input.blocks[i];
				if (cur?.type !== "text" || typeof cur.text !== "string") break;
				if (i > startIdx && isImageAdjacentShortCaption(input.blocks, i)) {
					break;
				}
				runBlocks.push(cur);
				parts.push(cur.text);
				i += 1;
			}
			const joinedText = parts.join("\n");
			runs.push({
				startIdx,
				endIdx: i - 1,
				blocks: runBlocks,
				joinedText,
				rawBytes: Buffer.byteLength(joinedText, "utf8"),
				isCaption: false,
			});
		} else {
			i += 1;
		}
	}

	const allTextParts: string[] = [];
	for (const b of input.blocks) {
		if (b?.type === "text" && typeof b.text === "string") {
			allTextParts.push(b.text);
		}
	}
	const joinedTextBytes = measureTextView(allTextParts);

	const derefInfo = extractSpillDerefInfo(
		input.cmdSig,
		input.displayDir,
		input.spillDir,
	);
	if (derefInfo) {
		if (runs.length === 0 || joinedTextBytes <= B_DEREF) {
			return {
				spilled: false,
				modified: false,
				bypassed: false,
				blocks: input.blocks.map((b) => ({ ...b })),
				writtenHostPaths: [],
				budgetBytes: B_DEREF,
				kv_reprefill_tok: 0,
			};
		}
		// Slice oversized text runs fairly accounting for all joined `\n` separators.
		const replacementByRun = new Map<number, string>();
		const alloc = allocateRuns({
			sizes: runs.map((r) => r.rawBytes),
			budgetBytes: B_DEREF,
			separatorCount: Math.max(0, runs.length - 1),
		});
		if (!alloc.feasible) {
			// Even empty strings with separators exceed B_DEREF: fail closed with original blocks.
			return {
				spilled: false,
				modified: false,
				bypassed: false,
				spillFailed: true,
				spillError: "separator overhead exceeds deref budget",
				blocks: input.blocks.map((b) => ({ ...b })),
				writtenHostPaths: [],
				budgetBytes: B_DEREF,
				kv_reprefill_tok: 0,
			};
		}
		for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
			const run = runs[rIdx];
			const share = alloc.shares[rIdx] ?? 0;
			if (!run) continue;
			if (run.rawBytes > share) {
				const sliced = sliceDerefView({
					rawText: run.joinedText,
					rawBytes: run.rawBytes,
					sourcePtr: derefInfo.sourcePtr,
					isTransformed: derefInfo.isTransformed,
					maxBytes: share,
				});
				replacementByRun.set(rIdx, sliced);
			}
		}
		const runByStart = new Map<number, { rIdx: number; run: TextRun }>();
		for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
			const run = runs[rIdx];
			if (run) runByStart.set(run.startIdx, { rIdx, run });
		}
		const nextBlocks: Record<string, unknown>[] = [];
		let cursor = 0;
		while (cursor < input.blocks.length) {
			const entry = runByStart.get(cursor);
			if (entry) {
				const replaced = replacementByRun.get(entry.rIdx);
				if (replaced !== undefined) {
					nextBlocks.push({ type: "text", text: replaced });
				} else {
					for (const orig of entry.run.blocks) {
						nextBlocks.push({ ...orig });
					}
				}
				cursor = entry.run.endIdx + 1;
			} else {
				const nonText = input.blocks[cursor];
				if (nonText) nextBlocks.push({ ...nonText });
				cursor += 1;
			}
		}
		return {
			spilled: false,
			modified: replacementByRun.size > 0,
			bypassed: false,
			blocks: nextBlocks,
			writtenHostPaths: [],
			budgetBytes: B_DEREF,
			kv_reprefill_tok: 0,
		};
	}

	if (runs.length === 0 || joinedTextBytes <= B_MIN) {
		return {
			spilled: false,
			modified: false,
			bypassed: false,
			blocks: input.blocks.map((b) => ({ ...b })),
			writtenHostPaths: [],
			budgetBytes: B_MIN,
			kv_reprefill_tok: 0,
		};
	}

	const combinedAll = runs.map((r) => r.joinedText).join("\n");
	const combinedBuf = Buffer.from(combinedAll, "utf8");
	const gzRatio = computeGzRatio(combinedBuf);
	const uniqLineRatio = computeUniqLineRatio(combinedAll);
	const effectiveEntropy = computeEffectiveEntropy(gzRatio, uniqLineRatio);
	const totalBudgetBytes = computeAdmitBudget(
		input.policy,
		input.occupancy,
		effectiveEntropy,
	);

	if (joinedTextBytes <= totalBudgetBytes) {
		return {
			spilled: false,
			modified: false,
			bypassed: false,
			blocks: input.blocks.map((b) => ({ ...b })),
			writtenHostPaths: [],
			budgetBytes: totalBudgetBytes,
			kv_reprefill_tok: 0,
		};
	}

	// Two-pass spill-reserve-aware allocation: measure the actual minimal CtxPtr
	// header size for the configured spill/display path first, then keep image-adjacent
	// short captions while guaranteeing the remaining runs can fit a valid pointer + stubs.
	const sepBytes = Buffer.byteLength(SLICE_SEP, "utf8");
	const rho =
		input.rhoHat !== undefined &&
		Number.isFinite(input.rhoHat) &&
		input.rhoHat > 0
			? input.rhoHat
			: 0.42;
	const shouldFold =
		gzRatio < LOW_GZ_THRESHOLD || uniqLineRatio < LOW_UNIQ_THRESHOLD;
	const stubBytes = Buffer.byteLength(MULTI_RUN_STUB, "utf8");

	const probePaths = resolveSpillPaths({
		...(input.spillDir ? { spillDir: input.spillDir } : {}),
		...(input.displayDir ? { displayDir: input.displayDir } : {}),
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
		...(input.flat !== undefined ? { flat: input.flat } : {}),
		uniqueSuffix: "0".repeat(20),
		turnIndex: input.turnIndex,
		callId: `${input.callId}_mixed`,
	});
	const probeMinRecord: CtxPtrRecord = {
		ctx_ptr: true,
		ptr: probePaths.displayPtr,
		bytes: combinedBuf.length,
		est_tok: Math.max(0, Math.round(Math.ceil(combinedAll.length * rho))),
		gz_ratio: Number(gzRatio.toFixed(4)),
		uniq_line_ratio: Number(uniqLineRatio.toFixed(4)),
		entropy: Number(effectiveEntropy.toFixed(4)),
		exit_code: input.exitCode ?? 0,
		cmd_sig: "",
		anchors: [],
		restore: "",
	};
	const minBareHeaderBytes =
		Buffer.byteLength(JSON.stringify(probeMinRecord), "utf8") + 16;
	const minPrimarySpillBytes = Math.max(
		256,
		minBareHeaderBytes + sepBytes + 32,
	);
	const minReserveForSpilled = (spilledCount: number): number =>
		spilledCount <= 0
			? 0
			: minPrimarySpillBytes + (spilledCount - 1) * stubBytes;

	let remainingBudget = totalBudgetBytes;
	const keepVerbatim = new Set<number>();
	let keptBlockCount = 0;

	const captionIndices = runs
		.map((_, idx) => idx)
		.filter((idx) => runs[idx]?.isCaption === true)
		.sort((a, b) => (runs[a]?.rawBytes ?? 0) - (runs[b]?.rawBytes ?? 0));
	for (const rIdx of captionIndices) {
		const run = runs[rIdx];
		if (!run) continue;
		const spilledAfter = runs.length - keepVerbatim.size - 1;
		const sepsAfter = Math.max(
			0,
			keptBlockCount + run.blocks.length + spilledAfter - 1,
		);
		if (
			totalBudgetBytes -
				(totalBudgetBytes - remainingBudget + run.rawBytes) -
				sepsAfter >=
			minReserveForSpilled(spilledAfter)
		) {
			keepVerbatim.add(rIdx);
			keptBlockCount += run.blocks.length;
			remainingBudget -= run.rawBytes;
		}
	}

	const otherIndices = runs
		.map((_, idx) => idx)
		.filter((idx) => !keepVerbatim.has(idx))
		.sort((a, b) => (runs[a]?.rawBytes ?? 0) - (runs[b]?.rawBytes ?? 0));
	let remainingCount = runs.length - keepVerbatim.size;
	for (const rIdx of otherIndices) {
		const run = runs[rIdx];
		if (!run) continue;
		const spilledAfter = runs.length - keepVerbatim.size - 1;
		const sepsAfter = Math.max(
			0,
			keptBlockCount + run.blocks.length + spilledAfter - 1,
		);
		const share = Math.floor(
			Math.max(0, remainingBudget - sepsAfter) / Math.max(1, remainingCount),
		);
		if (
			run.rawBytes <= share &&
			remainingBudget - run.rawBytes - sepsAfter >=
				minReserveForSpilled(spilledAfter)
		) {
			keepVerbatim.add(rIdx);
			keptBlockCount += run.blocks.length;
			remainingBudget -= run.rawBytes;
			remainingCount -= 1;
		} else {
			break;
		}
	}

	const createdFiles: string[] = [];
	const replacementByRun = new Map<number, string>();

	const resetAttempt = (): void => {
		for (const f of createdFiles) removeSpillFile(f);
		createdFiles.length = 0;
		replacementByRun.clear();
	};

	const cleanupAndFail = (errMsg: string): AdmitMixedToolOutput => {
		resetAttempt();
		return {
			spilled: false,
			modified: false,
			bypassed: false,
			spillFailed: true,
			spillError: errMsg,
			blocks: input.blocks.map((b) => ({ ...b })),
			writtenHostPaths: [],
			budgetBytes: totalBudgetBytes,
			kv_reprefill_tok: 0,
		};
	};

	const demoteLargestKeptRun = (): boolean => {
		let victimIdx: number | undefined;
		let victimBytes = -1;
		for (const rIdx of keepVerbatim) {
			const bytes = runs[rIdx]?.rawBytes ?? 0;
			if (
				bytes > victimBytes ||
				(bytes === victimBytes && rIdx > (victimIdx ?? -1))
			) {
				victimBytes = bytes;
				victimIdx = rIdx;
			}
		}
		if (victimIdx === undefined) return false;
		keepVerbatim.delete(victimIdx);
		const victimRun = runs[victimIdx];
		keptBlockCount -= victimRun ? victimRun.blocks.length : 0;
		remainingBudget += Math.max(0, victimBytes);
		return true;
	};

	while (true) {
		const spillRunIndices = runs
			.map((_, idx) => idx)
			.filter((idx) => !keepVerbatim.has(idx));

		if (spillRunIndices.length === 0) {
			return {
				spilled: false,
				modified: false,
				bypassed: false,
				blocks: input.blocks.map((b) => ({ ...b })),
				writtenHostPaths: [],
				budgetBytes: totalBudgetBytes,
				kv_reprefill_tok: 0,
			};
		}

		let headerFitFailed = false;
		let headerFitErr = "ctx_ptr header exceeds combined mixed budget";

		// Deduct exact join separators across all kept text blocks + spilled run slots.
		const outputTextSlots = keptBlockCount + spillRunIndices.length;
		const sepOverhead = Math.max(0, outputTextSlots - 1);
		const netSpillBudget = remainingBudget - sepOverhead;
		const perRunShare = Math.floor(netSpillBudget / spillRunIndices.length);
		if (
			netSpillBudget > 0 &&
			(spillRunIndices.length === 1 || perRunShare >= minPrimarySpillBytes)
		) {
			const remainder = netSpillBudget - perRunShare * spillRunIndices.length;
			for (let k = 0; k < spillRunIndices.length; k += 1) {
				const rIdx = spillRunIndices[k];
				if (rIdx === undefined) continue;
				const run = runs[rIdx];
				if (!run) continue;
				const runBudget = perRunShare + (k < remainder ? 1 : 0);
				const anchors = collectOutputAnchors(
					run.joinedText,
					12,
					input.extraAnchorPatterns ?? [],
				);
				const built = buildCtxPtrRecord({
					rawData: Buffer.from(run.joinedText, "utf8"),
					turnIndex: input.turnIndex,
					callId: `${input.callId}_r${rIdx}`,
					...(input.spillDir ? { spillDir: input.spillDir } : {}),
					...(input.displayDir ? { displayDir: input.displayDir } : {}),
					...(input.sessionId ? { sessionId: input.sessionId } : {}),
					...(input.flat !== undefined ? { flat: input.flat } : {}),
					estTok: Math.ceil(run.joinedText.length * rho),
					gzRatio,
					uniqLineRatio,
					entropy: effectiveEntropy,
					exitCode: input.exitCode ?? 0,
					...(input.cmdSig ? { cmdSig: input.cmdSig } : {}),
					anchors,
					...(input.skipDiskWrite !== undefined
						? { skipDiskWrite: input.skipDiskWrite }
						: {}),
				});
				if (built.status === "failed") {
					return cleanupAndFail(built.error ?? "spill failed");
				}
				if (built.writtenHostPath) {
					createdFiles.push(built.writtenHostPath);
				}
				const fitted =
					fitCtxPtrHeader(
						built.record,
						Math.max(0, runBudget - sepBytes - 128),
					) ?? fitCtxPtrHeader(built.record, runBudget);
				if (!fitted) {
					headerFitFailed = true;
					headerFitErr = "ctx_ptr header exceeds allocated run budget";
					break;
				}
				const runErrorRange =
					(spillRunIndices.length === 1 ? input.errorByteRange : undefined) ??
					(input.autoDetectErrorRange === true &&
					!shouldFold &&
					spillRunIndices.length === 1
						? detectMidLogErrorByteRange(run.joinedText, runBudget)
						: undefined);
				const view = assembleSpillView({
					headerLine: fitted.headerLine,
					rawText: run.joinedText,
					ptr: fitted.record.ptr,
					rawBytes: run.rawBytes,
					budgetBytes: runBudget,
					shouldFold,
					...(input.extraAnchorPatterns
						? { extraPatterns: input.extraAnchorPatterns }
						: {}),
					...(input.extraErrorRx ? { extraErrorRx: input.extraErrorRx } : {}),
					...(runErrorRange ? { errorByteRange: runErrorRange } : {}),
				});
				replacementByRun.set(rIdx, view);
			}
		} else {
			const secondaryCount = spillRunIndices.length - 1;
			const primaryBudget = netSpillBudget - secondaryCount * stubBytes;
			const primaryRunIdx = spillRunIndices[0];
			if (primaryRunIdx === undefined || primaryBudget <= 0) {
				headerFitFailed = true;
				headerFitErr = "insufficient budget for combined mixed spill";
			} else {
				const frameIndex = spillRunIndices.map((rIdx) => ({
					idx: rIdx,
					len: Buffer.byteLength(runs[rIdx]?.joinedText ?? "", "utf8"),
				}));
				const frameHeader = `${JSON.stringify({ v: 1, runs: frameIndex })}\n`;
				const combinedSpilled = `${frameHeader}${spillRunIndices
					.map((rIdx) => runs[rIdx]?.joinedText ?? "")
					.join("")}`;
				const combinedSpilledBuf = Buffer.from(combinedSpilled, "utf8");
				const anchors = collectOutputAnchors(
					combinedSpilled,
					12,
					input.extraAnchorPatterns ?? [],
				);
				const built = buildCtxPtrRecord({
					rawData: combinedSpilledBuf,
					turnIndex: input.turnIndex,
					callId: `${input.callId}_mixed`,
					...(input.spillDir ? { spillDir: input.spillDir } : {}),
					...(input.displayDir ? { displayDir: input.displayDir } : {}),
					...(input.sessionId ? { sessionId: input.sessionId } : {}),
					...(input.flat !== undefined ? { flat: input.flat } : {}),
					estTok: Math.ceil(combinedSpilled.length * rho),
					gzRatio,
					uniqLineRatio,
					entropy: effectiveEntropy,
					exitCode: input.exitCode ?? 0,
					...(input.cmdSig ? { cmdSig: input.cmdSig } : {}),
					anchors,
					...(input.skipDiskWrite !== undefined
						? { skipDiskWrite: input.skipDiskWrite }
						: {}),
				});
				if (built.status === "failed") {
					return cleanupAndFail(built.error ?? "spill failed");
				}
				if (built.writtenHostPath) {
					createdFiles.push(built.writtenHostPath);
				}
				const fitted =
					fitCtxPtrHeader(
						built.record,
						Math.max(0, primaryBudget - sepBytes - 128),
					) ?? fitCtxPtrHeader(built.record, primaryBudget);
				if (!fitted) {
					headerFitFailed = true;
					headerFitErr = "ctx_ptr header exceeds combined mixed budget";
				} else {
					const primaryView = assembleSpillView({
						headerLine: fitted.headerLine,
						rawText: combinedSpilled,
						ptr: fitted.record.ptr,
						rawBytes: combinedSpilledBuf.length,
						budgetBytes: primaryBudget,
						shouldFold,
						...(input.extraAnchorPatterns
							? { extraPatterns: input.extraAnchorPatterns }
							: {}),
						...(input.extraErrorRx ? { extraErrorRx: input.extraErrorRx } : {}),
					});
					replacementByRun.set(primaryRunIdx, primaryView);
					for (let k = 1; k < spillRunIndices.length; k += 1) {
						const rIdx = spillRunIndices[k];
						if (rIdx !== undefined) replacementByRun.set(rIdx, MULTI_RUN_STUB);
					}
				}
			}
		}

		if (!headerFitFailed) {
			const candidateParts: string[] = [];
			for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
				const replaced = replacementByRun.get(rIdx);
				if (replaced !== undefined) {
					candidateParts.push(replaced);
				} else {
					const run = runs[rIdx];
					if (run) {
						for (const orig of run.blocks) {
							if (typeof orig.text === "string") candidateParts.push(orig.text);
						}
					}
				}
			}
			if (measureTextView(candidateParts) <= totalBudgetBytes) {
				break;
			}
			headerFitErr = "final joined text view exceeds budgetBytes";
		}
		resetAttempt();
		if (!demoteLargestKeptRun()) {
			return cleanupAndFail(headerFitErr);
		}
	}

	const nextBlocks: Record<string, unknown>[] = [];
	const runByStart = new Map<number, { rIdx: number; run: TextRun }>();
	for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
		const run = runs[rIdx];
		if (run) runByStart.set(run.startIdx, { rIdx, run });
	}
	let cursor = 0;
	while (cursor < input.blocks.length) {
		const entry = runByStart.get(cursor);
		if (entry) {
			const replaced = replacementByRun.get(entry.rIdx);
			if (replaced !== undefined) {
				nextBlocks.push({ type: "text", text: replaced });
			} else {
				for (const orig of entry.run.blocks) {
					nextBlocks.push({ ...orig });
				}
			}
			cursor = entry.run.endIdx + 1;
		} else {
			const nonText = input.blocks[cursor];
			if (nonText) nextBlocks.push({ ...nonText });
			cursor += 1;
		}
	}

	return {
		spilled: true,
		modified: true,
		bypassed: false,
		blocks: nextBlocks,
		writtenHostPaths: createdFiles,
		budgetBytes: totalBudgetBytes,
		kv_reprefill_tok: 0,
	};
}
