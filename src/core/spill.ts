// L0: Session-scoped path sanitization, crash-atomic spill persistence,
// and canonical CtxPtr construction.
// Zero internal module imports.

import { createHash, randomBytes } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	renameSync,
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

	const hostBase = opts.spillDir?.trim() || "";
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
