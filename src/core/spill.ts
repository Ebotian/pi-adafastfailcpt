// L0: Session-scoped path sanitization, crash-atomic spill persistence,
// and canonical CtxPtr construction.
// Zero internal module imports.

import { createHash, randomBytes } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

let tmpCounter = 0;
let spillSeq = 0;

export type SpillStatus = "written" | "simulated" | "failed";

export const CTX_PTR_MARKER = '"ctx_ptr":true';

export function getDefaultSpillDir(): string {
	return path.join(os.tmpdir(), "pi-adafastfailcpt");
}

export interface CtxPtrRecord {
	readonly ctx_ptr: true;
	readonly ptr: string;
	readonly bytes: number;
	readonly est_tok: number;
	readonly gz_ratio: number;
	readonly uniq_line_ratio: number;
	readonly entropy: number;
	readonly exit_code: number;
	readonly cmd_sig: string;
	readonly anchors: string[];
	readonly restore: string;
}

export interface SpillPaths {
	readonly fileName: string;
	readonly hostPath: string | null;
	readonly displayPtr: string;
}

export function sanitizeToken(raw: string): string {
	const cleaned = raw
		.replace(/\.\.+/g, "_")
		.replace(/[^A-Za-z0-9_.-]+/g, "_")
		.replace(/^[_.-]+|[_.-]+$/g, "");
	return cleaned.length > 0 ? cleaned.slice(0, 64) : "id";
}

export function resolveSpillPaths(opts: {
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly turnIndex: number;
	readonly callId: string;
	readonly ext?: string;
	readonly flat?: boolean;
	readonly uniqueSuffix?: string;
}): SpillPaths {
	const safeTurn = Math.max(0, Math.trunc(opts.turnIndex));
	const safeCall = sanitizeToken(opts.callId);
	const idHash = createHash("sha256")
		.update(opts.callId)
		.digest("hex")
		.slice(0, 8);
	const safeExt = sanitizeToken(opts.ext ?? "log");
	const safeSuffix = opts.uniqueSuffix ? sanitizeToken(opts.uniqueSuffix) : "";
	const fileName = safeSuffix
		? `t${safeTurn}_${safeCall}_${idHash}_${safeSuffix}.${safeExt}`
		: `t${safeTurn}_${safeCall}_${idHash}.${safeExt}`;

	const trimmedSession = opts.sessionId?.trim() ?? "";
	const safeSession =
		!opts.flat && trimmedSession.length > 0
			? sanitizeToken(trimmedSession)
			: null;

	const rawHostBase = opts.spillDir?.trim() || "";
	const hostBase = rawHostBase ? path.resolve(rawHostBase) : "";
	const hostPath = hostBase
		? safeSession
			? path.join(hostBase, safeSession, fileName)
			: path.join(hostBase, fileName)
		: null;

	const rawDisplayBase = opts.displayDir?.trim().replace(/\/+$/, "") || "";
	const displayPtr = rawDisplayBase
		? rawDisplayBase.startsWith("/")
			? safeSession
				? path.posix.join(rawDisplayBase, safeSession, fileName)
				: path.posix.join(rawDisplayBase, fileName)
			: safeSession
				? `${rawDisplayBase}/${safeSession}/${fileName}`
				: `${rawDisplayBase}/${fileName}`
		: (hostPath ??
			(safeSession
				? path.join(getDefaultSpillDir(), safeSession, fileName)
				: path.join(getDefaultSpillDir(), fileName)));

	return {
		fileName,
		hostPath,
		displayPtr,
	};
}

/**
 * Same-directory temp write + POSIX rename(2) for process-crash atomic path
 * visibility. Power-loss durability (fsync fd+dir) is explicitly out of scope
 * for ephemeral session spill files.
 */
export function atomicSpillBytes(
	filePath: string,
	data: Buffer | string,
	opts?: { readonly exclusive?: boolean },
): void {
	const dir = path.dirname(filePath);
	mkdirSync(dir, { recursive: true });
	tmpCounter += 1;
	const nonce = randomBytes(2).toString("hex");
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${tmpCounter}-${nonce}`;
	writeFileSync(tmp, data, { flag: "wx" });
	try {
		if (opts?.exclusive === true) {
			try {
				linkSync(tmp, filePath);
				unlinkSync(tmp);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code === "EEXIST") {
					throw err;
				}
				if (
					code === "EXDEV" ||
					code === "EPERM" ||
					code === "ENOTSUP" ||
					code === "ENOSYS"
				) {
					renameSync(tmp, filePath);
				} else {
					throw err;
				}
			}
		} else {
			renameSync(tmp, filePath);
		}
	} catch (err) {
		try {
			unlinkSync(tmp);
		} catch {
			// Ignore cleanup errors.
		}
		throw err;
	}
}

function makeSpillUniqueSuffix(): string {
	spillSeq += 1;
	return `${process.pid.toString(36)}${spillSeq.toString(36)}${randomBytes(3).toString("hex")}`;
}

export function buildCtxPtrRecord(opts: {
	readonly rawData: Buffer | string;
	readonly turnIndex: number;
	readonly callId: string;
	readonly spillDir?: string;
	readonly displayDir?: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly uniqueSuffix?: string;
	readonly estTok: number;
	readonly gzRatio: number;
	readonly uniqLineRatio: number;
	readonly entropy: number;
	readonly exitCode?: number;
	readonly cmdSig?: string;
	readonly anchors?: readonly string[];
	readonly skipDiskWrite?: boolean;
}): {
	readonly record: CtxPtrRecord;
	readonly headerLine: string;
	readonly writtenHostPath: string | null;
	readonly status: SpillStatus;
	readonly error?: string;
} {
	const rawBuf =
		typeof opts.rawData === "string"
			? Buffer.from(opts.rawData, "utf8")
			: opts.rawData;

	let paths = resolveSpillPaths({
		...(opts.spillDir ? { spillDir: opts.spillDir } : {}),
		...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
		...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
		...(opts.flat !== undefined ? { flat: opts.flat } : {}),
		...(opts.uniqueSuffix ? { uniqueSuffix: opts.uniqueSuffix } : {}),
		turnIndex: opts.turnIndex,
		callId: opts.callId,
	});

	let writtenHostPath: string | null = null;
	let status: SpillStatus;
	let error: string | undefined;

	if (opts.skipDiskWrite === true) {
		status = "simulated";
	} else if (!opts.spillDir?.trim()) {
		status = "failed";
		error = "missing spillDir";
	} else {
		status = "failed";
		for (let attempt = 0; attempt < 4; attempt += 1) {
			const suffix =
				attempt === 0 && opts.uniqueSuffix
					? opts.uniqueSuffix
					: makeSpillUniqueSuffix();
			paths = resolveSpillPaths({
				spillDir: opts.spillDir,
				...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
				...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
				...(opts.flat !== undefined ? { flat: opts.flat } : {}),
				uniqueSuffix: suffix,
				turnIndex: opts.turnIndex,
				callId: opts.callId,
			});
			if (!paths.hostPath) {
				error = "missing host spill path";
				break;
			}
			try {
				atomicSpillBytes(paths.hostPath, rawBuf, { exclusive: true });
				writtenHostPath = paths.hostPath;
				status = "written";
				error = undefined;
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				error = err instanceof Error ? err.message : String(err);
				if (code !== "EEXIST") {
					break;
				}
			}
		}
	}

	const anchors = opts.anchors ? [...opts.anchors].slice(0, 12) : [];
	const firstAnchor = anchors[0] ?? "<pat>";
	const record: CtxPtrRecord = {
		ctx_ptr: true,
		ptr: paths.displayPtr,
		bytes: rawBuf.length,
		est_tok: Math.max(0, Math.round(opts.estTok)),
		gz_ratio: Number(opts.gzRatio.toFixed(4)),
		uniq_line_ratio: Number(opts.uniqLineRatio.toFixed(4)),
		entropy: Number(opts.entropy.toFixed(4)),
		exit_code: opts.exitCode ?? 0,
		cmd_sig: (opts.cmdSig ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
		anchors,
		restore: `rg -n ${firstAnchor} ${paths.displayPtr}`,
	};
	return {
		record,
		headerLine: JSON.stringify(record),
		writtenHostPath,
		status,
		...(error !== undefined ? { error } : {}),
	};
}

export function removeSpillFile(hostPath: string | null | undefined): void {
	if (!hostPath) return;
	try {
		unlinkSync(hostPath);
	} catch {
		// Ignore missing/already-removed spill files.
	}
}

export function fitCtxPtrHeader(
	record: CtxPtrRecord,
	maxHeaderBytes: number,
): {
	readonly record: CtxPtrRecord;
	readonly headerLine: string;
} | null {
	if (!Number.isFinite(maxHeaderBytes) || maxHeaderBytes <= 0) {
		return null;
	}
	const cur: {
		ctx_ptr: true;
		ptr: string;
		bytes: number;
		est_tok: number;
		gz_ratio: number;
		uniq_line_ratio: number;
		entropy: number;
		exit_code: number;
		cmd_sig: string;
		anchors: string[];
		restore: string;
	} = {
		...record,
		anchors: [...record.anchors],
	};

	const buildRestore = (anchors: readonly string[], ptr: string): string =>
		`rg -n ${anchors[0] ?? "<pat>"} ${ptr}`;

	let headerLine = JSON.stringify(cur);
	while (Buffer.byteLength(headerLine, "utf8") > maxHeaderBytes) {
		if (cur.anchors.length > 0) {
			cur.anchors.pop();
			if (cur.restore.length > 0) {
				cur.restore = buildRestore(cur.anchors, cur.ptr);
			}
		} else if (cur.cmd_sig.length > 0) {
			const cps = Array.from(cur.cmd_sig);
			cur.cmd_sig =
				cps.length <= 16
					? ""
					: cps.slice(0, Math.floor(cps.length / 2)).join("");
		} else if (cur.restore.length > 0) {
			cur.restore = "";
		} else {
			return null;
		}
		headerLine = JSON.stringify(cur);
	}

	return { record: cur, headerLine };
}

function resolveReadableSpillPath(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
	} = {},
): string | null {
	const displayBase = opts.displayDir?.trim().replace(/\/+$/, "") || "";
	const spillBase = opts.spillDir?.trim() || "";

	if (displayBase) {
		if (!spillBase) return null;
		const prefix = `${displayBase}/`;
		if (!ptr.ptr.startsWith(prefix)) return null;
		const rel = ptr.ptr.slice(prefix.length);
		const hostRoot = path.resolve(spillBase);
		const candidate = path.resolve(hostRoot, rel);
		return candidate.startsWith(`${hostRoot}${path.sep}`) ? candidate : null;
	}
	if (path.isAbsolute(ptr.ptr)) {
		return path.resolve(ptr.ptr);
	}
	if (spillBase) {
		const hostRoot = path.resolve(spillBase);
		const direct = path.resolve(ptr.ptr);
		if (direct.startsWith(`${hostRoot}${path.sep}`)) {
			return direct;
		}
		const candidate = path.resolve(hostRoot, ptr.ptr);
		return candidate.startsWith(`${hostRoot}${path.sep}`) ? candidate : null;
	}
	return null;
}

export function verifyExistingSpillReadable(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly skipDiskWrite?: boolean;
	} = {},
): boolean {
	if (opts.skipDiskWrite === true) return true;
	const candidate = resolveReadableSpillPath(ptr, opts);
	if (!candidate) return false;

	try {
		const st = statSync(candidate);
		if (!st.isFile()) return false;
		accessSync(candidate, fsConstants.R_OK);
		if (ptr.bytes > 0 && st.size !== ptr.bytes) return false;
		return true;
	} catch {
		return false;
	}
}

export function readSpillTextIfReadable(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly maxReadBytes?: number;
	} = {},
): string | null {
	const candidate = resolveReadableSpillPath(ptr, opts);
	if (!candidate) return null;
	const maxReadBytes = opts.maxReadBytes ?? 8 * 1024 * 1024;
	try {
		const st = statSync(candidate);
		if (!st.isFile()) return null;
		if (st.size > maxReadBytes) return null;
		accessSync(candidate, fsConstants.R_OK);
		if (ptr.bytes > 0 && st.size !== ptr.bytes) return null;
		return readFileSync(candidate, "utf8");
	} catch {
		return null;
	}
}

export function readTailTextIfReadable(
	filePath: string,
	maxBytes = 65_536,
): string | null {
	const trimmed = filePath.trim();
	if (!trimmed || !path.isAbsolute(trimmed)) return null;
	const candidate = path.resolve(trimmed);
	const cap =
		Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : 65_536;
	try {
		const preStat = statSync(candidate);
		if (!preStat.isFile()) return null;
		accessSync(candidate, fsConstants.R_OK);
		if (preStat.size === 0) return "";
		const fd = openSync(candidate, "r");
		try {
			const st = fstatSync(fd);
			if (!st.isFile() || st.size <= 0) return "";
			const readLen = Math.min(st.size, cap);
			const offset = st.size - readLen;
			const buf = Buffer.allocUnsafe(readLen);
			let totalRead = 0;
			while (totalRead < readLen) {
				const n = readSync(
					fd,
					buf,
					totalRead,
					readLen - totalRead,
					offset + totalRead,
				);
				if (n <= 0) break;
				totalRead += n;
			}
			let start = 0;
			if (offset > 0) {
				while (start < totalRead && ((buf[start] ?? 0) & 0xc0) === 0x80) {
					start += 1;
				}
			}
			return buf.subarray(start, totalRead).toString("utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}
