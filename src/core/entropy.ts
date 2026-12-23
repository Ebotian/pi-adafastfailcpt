// L0: Information-theoretic redundancy scoring, UTF-8 safe head/tail slicing,
// RLE/dedup + error hoisting, and generic anchor extraction.
// Zero internal module imports.

import { deflateSync } from "node:zlib";

const DEFAULT_ERROR_LINE_RX =
	/\b(?:error|exception|traceback|segfault|sigsegv|denied|failed|fatal|panic|permission denied|timed out|timeout)\b/i;

const HEX_ADDR_RX = /\b0x[0-9a-fA-F]{4,}\b/g;
const URL_RX = /https?:\/\/[^\s"'<>)]{4,120}/g;
const ABS_PATH_RX =
	/(?:^|[\s"'`(=:])(\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)/g;
const REL_PATH_RX =
	/(?:^|[\s"'`(=:])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})/g;
const SYM_IDENT_RX = /\b(?:sym|fcn|sub|loc)\.[A-Za-z0-9_]{2,48}\b/g;

export function computeGzRatio(raw: Buffer | string): number {
	const buf = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
	if (buf.length === 0) return 1;
	const compressed = deflateSync(buf, { level: 6 }).length;
	const ratio = compressed / buf.length;
	return Number(Math.min(1, Math.max(0.0001, ratio)).toFixed(4));
}

export function computeUniqLineRatio(text: string): number {
	const lines = text.split(/\r?\n/);
	let nonEmpty = 0;
	const uniq = new Set<string>();
	for (const line of lines) {
		const trimmed = line.trim();
		if (trimmed.length === 0) continue;
		nonEmpty += 1;
		uniq.add(trimmed);
	}
	if (nonEmpty === 0) return 1;
	return Number((uniq.size / nonEmpty).toFixed(4));
}

export function computeEffectiveEntropy(
	gzRatio: number,
	uniqLineRatio: number,
	omega = 0.6,
): number {
	const w = Number.isFinite(omega) ? Math.min(1, Math.max(0, omega)) : 0.6;
	const g = Number.isFinite(gzRatio)
		? Math.min(1, Math.max(0.0001, gzRatio))
		: 1;
	const u = Number.isFinite(uniqLineRatio)
		? Math.min(1, Math.max(0.0001, uniqLineRatio))
		: 1;
	const raw = g ** w * u ** (1 - w);
	return Number(Math.min(1, Math.max(0.05, raw)).toFixed(4));
}

function truncateUtf8Prefix(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let end = maxBytes;
	while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
		end -= 1;
	}
	return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8Suffix(buf: Buffer, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (buf.length <= maxBytes) return buf.toString("utf8");
	let start = buf.length - maxBytes;
	while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) {
		start += 1;
	}
	return buf.subarray(start).toString("utf8");
}

export function sliceUtf8HeadTail(
	text: string,
	maxBytes: number,
	separator = "\n...\n",
	headFraction = 0.65,
): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	const sepBuf = Buffer.from(separator, "utf8");
	if (sepBuf.length >= maxBytes) {
		return truncateUtf8Prefix(buf, maxBytes);
	}

	const avail = maxBytes - sepBuf.length;
	const frac = Number.isFinite(headFraction)
		? Math.min(0.95, Math.max(0.05, headFraction))
		: 0.65;
	const headBudget = Math.floor(avail * frac);
	const tailBudget = avail - headBudget;
	const head = truncateUtf8Prefix(buf, headBudget);
	const tail = truncateUtf8Suffix(buf, tailBudget);
	const combined = `${head}${separator}${tail}`;
	if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
		return combined;
	}
	return truncateUtf8Prefix(Buffer.from(combined, "utf8"), maxBytes);
}

export function clipScalar(text: string, maxUnits: number): string {
	if (!Number.isFinite(maxUnits) || maxUnits <= 0) return "";
	const limit = Math.trunc(maxUnits);
	if (text.length <= limit) return text;
	const prev = text.charCodeAt(limit - 1);
	if (prev >= 0xd800 && prev <= 0xdbff) {
		return text.slice(0, limit - 1);
	}
	return text.slice(0, limit);
}

export function foldLowEntropyText(
	rawText: string,
	maxBytes: number,
	separator = "\n...\n",
	extraErrorRx?: RegExp,
): string {
	const safeExtraRx = extraErrorRx
		? new RegExp(extraErrorRx.source, extraErrorRx.flags.replace(/[gy]/g, ""))
		: undefined;
	const lines = rawText.split(/\r?\n/);
	const hoistedErrors: string[] = [];
	const seenErrors = new Set<string>();
	const counts = new Map<string, number>();
	const order: string[] = [];

	let prev: string | null = null;
	let runCount = 0;
	const rleLines: string[] = [];
	const flushRun = (): void => {
		if (prev === null) return;
		rleLines.push(runCount > 1 ? `${prev} [x${runCount}]` : prev);
	};

	for (const rawLine of lines) {
		const line = rawLine.trimEnd();
		const isError =
			DEFAULT_ERROR_LINE_RX.test(line) || safeExtraRx?.test(line) === true;
		if (isError && hoistedErrors.length < 20 && !seenErrors.has(line)) {
			seenErrors.add(line);
			hoistedErrors.push(clipScalar(line, 240));
		}
		if (line === prev) {
			runCount += 1;
		} else {
			flushRun();
			prev = line;
			runCount = 1;
		}
		const prevTotal = counts.get(line) ?? 0;
		if (prevTotal === 0) order.push(line);
		counts.set(line, prevTotal + 1);
	}
	flushRun();

	const bodyLines =
		order.length < rleLines.length * 0.7
			? order.map((line) => {
					const n = counts.get(line) ?? 1;
					return n > 1 ? `${line} [dup x${n}]` : line;
				})
			: rleLines;

	const header =
		hoistedErrors.length > 0
			? `[hoisted_errors:${hoistedErrors.length}]\n${hoistedErrors.join("\n")}\n`
			: "";
	const folded = `${header}${bodyLines.join("\n")}`;
	return sliceUtf8HeadTail(folded, maxBytes, separator);
}

export function extractGenericAnchors(
	text: string,
	maxAnchors = 16,
	extraPatterns: readonly RegExp[] = [],
): string[] {
	const seen = new Set<string>();
	const limit = Math.max(0, Math.trunc(maxAnchors));
	if (limit === 0) return [];

	const add = (raw: string | undefined): void => {
		if (!raw) return;
		const cleaned = raw.trim().replace(/[,;:.]+$/, "");
		if (cleaned.length < 3 || cleaned.length > 120) return;
		if (!seen.has(cleaned) && seen.size < limit) {
			seen.add(cleaned);
		}
	};

	const scanPattern = (rx: RegExp, captureGroup = 0): void => {
		if (seen.size >= limit) return;
		const flags = rx.flags.includes("g") ? rx.flags : `${rx.flags}g`;
		const clone = new RegExp(rx.source, flags);
		for (const m of text.matchAll(clone)) {
			add(m[captureGroup] ?? m[0]);
			if (seen.size >= limit) return;
		}
	};

	for (const rx of extraPatterns) {
		scanPattern(rx, 0);
	}
	scanPattern(HEX_ADDR_RX, 0);
	scanPattern(URL_RX, 0);
	scanPattern(SYM_IDENT_RX, 0);
	scanPattern(ABS_PATH_RX, 1);
	scanPattern(REL_PATH_RX, 1);

	return [...seen];
}
