// L2: Fast-timescale continuous Pass-by-Pointer admission filter operating at zero KV re-prefill cost.
// Module deps: mod.config, mod.entropy, mod.spill ONLY.

import {
	B_CAP,
	B_MIN,
	type CtxPolicy,
	clampUnit,
	sigmoid,
} from "../core/config.ts";
import {
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	extractGenericAnchors,
	foldLowEntropyText,
	sliceUtf8HeadTail,
} from "../core/entropy.ts";
import { buildCtxPtrRecord, type CtxPtrRecord } from "../core/spill.ts";

const LOW_GZ_THRESHOLD = 0.25;
const LOW_UNIQ_THRESHOLD = 0.45;
const SLICE_SEP = "\n---slice---\n";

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
	readonly skipDiskWrite?: boolean;
}

export interface AdmitToolOutput {
	readonly spilled: boolean;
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

export function assembleSpillView(opts: {
	readonly headerLine: string;
	readonly rawText: string;
	readonly ptr: string;
	readonly rawBytes: number;
	readonly budgetBytes: number;
	readonly shouldFold: boolean;
	readonly extraPatterns?: readonly RegExp[];
	readonly extraErrorRx?: RegExp;
}): string {
	const overhead =
		Buffer.byteLength(opts.headerLine, "utf8") +
		Buffer.byteLength(SLICE_SEP, "utf8");
	const remainingBudget = Math.max(128, opts.budgetBytes - overhead);
	const omitBanner = `\n...[spilled ${opts.rawBytes}B -> ${opts.ptr}]...\n`;
	const digest = buildInlineDigest(
		opts.rawText,
		remainingBudget,
		omitBanner,
		opts.shouldFold,
		opts.extraErrorRx,
	);
	const combined = `${opts.headerLine}${SLICE_SEP}${digest}`;
	if (Buffer.byteLength(combined, "utf8") <= opts.budgetBytes) {
		return combined;
	}
	return sliceUtf8HeadTail(combined, opts.budgetBytes, "\n...\n");
}

export function admitToolOutput(input: AdmitToolInput): AdmitToolOutput {
	if (shouldBypassNested(input.parentToolCallId)) {
		return {
			spilled: false,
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
	if (rawBuf.length <= B_MIN) {
		return {
			spilled: false,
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
	const { record, headerLine, writtenHostPath, status, error } =
		buildCtxPtrRecord({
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

	const shouldFold =
		gzRatio < LOW_GZ_THRESHOLD || uniqLineRatio < LOW_UNIQ_THRESHOLD;
	const text = assembleSpillView({
		headerLine,
		rawText: input.rawText,
		ptr: record.ptr,
		rawBytes: rawBuf.length,
		budgetBytes,
		shouldFold,
		...(input.extraAnchorPatterns
			? { extraPatterns: input.extraAnchorPatterns }
			: {}),
		...(input.extraErrorRx ? { extraErrorRx: input.extraErrorRx } : {}),
	});

	return {
		spilled: true,
		folded: shouldFold,
		bypassed: false,
		text,
		ctxPtr: record,
		writtenHostPath,
		budgetBytes,
		effectiveEntropy,
		gzRatio,
		uniqLineRatio,
		kv_reprefill_tok: 0,
	};
}
