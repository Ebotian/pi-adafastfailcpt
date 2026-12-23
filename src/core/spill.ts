// L0: Session-scoped path sanitization, exclusive crash-atomic spill persistence,
// quota accounting, manifest-verified ownership checks, and canonical CtxPtr construction.
// Zero internal module imports.

import { createHash, randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

let tmpCounter = 0;
let spillSeq = 0;

export type SpillStatus = "written" | "simulated" | "failed";

export const CTX_PTR_MARKER = '"ctx_ptr":true';
const DEFAULT_SESSION_QUOTA_BYTES = 256 * 1024 * 1024;
const MANIFEST_DIR_NAME = ".pi-ada-spill-manifests";
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

interface SpillManifestEntry {
	readonly hostPath: string;
	readonly displayPtr: string;
	readonly sessionId: string;
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly sha256: string;
	readonly flat: boolean;
	readonly deleted?: boolean;
}

interface QuotaLedger {
	usedBytes: number;
	reservedBytes: number;
	reconciled: boolean;
}

const quotaLedgers = new Map<string, QuotaLedger>();
const manifestCache = new Map<string, Map<string, SpillManifestEntry>>();
const pathMetaCache = new Map<
	string,
	{
		readonly root: string;
		readonly sessionKey: string;
		readonly size: number;
		readonly createdByProcess: boolean;
	}
>();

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
	readonly restore_argv?: readonly string[];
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

export function encodeRestore(
	ptr: string,
	anchor?: string,
): { readonly argv: readonly string[]; readonly cmd: string } {
	const cleanAnchor =
		anchor !== undefined && anchor.length > 0 && anchor !== "<pat>"
			? anchor
			: undefined;
	const argv =
		cleanAnchor !== undefined
			? ["rg", "-n", "-F", "--", cleanAnchor, ptr]
			: ["sed", "-n", "1,200p", "--", ptr];
	const cmd = argv.map((part) => `'${part.replace(/'/g, "'\\''")}'`).join(" ");
	return { argv, cmd };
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

export function enforceSessionQuota(opts: {
	readonly spillDir: string;
	readonly sessionId?: string;
	readonly flat?: boolean;
	readonly bytes: number;
	readonly action?: "reserve" | "commit" | "release";
	readonly quotaBytes?: number;
}): { readonly allowed: boolean; readonly error?: string } {
	const root = path.resolve(opts.spillDir);
	const sessionKey = opts.sessionId?.trim() || "__default__";
	const ledgerKey = `${root}\0${sessionKey}`;
	const rawEnv = process.env.PI_ADA_SESSION_QUOTA_BYTES;
	const envQuota = rawEnv !== undefined ? Number(rawEnv) : Number.NaN;
	const quota =
		opts.quotaBytes !== undefined &&
		Number.isFinite(opts.quotaBytes) &&
		opts.quotaBytes >= 0
			? Math.trunc(opts.quotaBytes)
			: Number.isFinite(envQuota) && envQuota >= 0
				? Math.trunc(envQuota)
				: DEFAULT_SESSION_QUOTA_BYTES;

	let ledger = quotaLedgers.get(ledgerKey);
	if (!ledger) {
		ledger = { usedBytes: 0, reservedBytes: 0, reconciled: false };
		quotaLedgers.set(ledgerKey, ledger);
	}

	const bytes = Math.max(0, Math.trunc(opts.bytes));
	const action = opts.action ?? "reserve";
	const rawSession = opts.sessionId?.trim() ?? "";
	const safeSessionDir = rawSession
		.replace(/\.\.+/g, "_")
		.replace(/[^A-Za-z0-9_.-]+/g, "_")
		.replace(/^[_.-]+|[_.-]+$/g, "")
		.slice(0, 64);

	if (action === "reserve") {
		if (!ledger.reconciled) {
			let total = 0;
			const scanDir =
				!opts.flat && rawSession
					? path.join(root, safeSessionDir || "id")
					: root;
			try {
				for (const entry of readdirSync(scanDir, { withFileTypes: true })) {
					if (!entry.isFile()) continue;
					try {
						const st = lstatSync(path.join(scanDir, entry.name));
						if (st.isFile()) total += st.size;
					} catch {
						// Ignore concurrently removed files.
					}
				}
			} catch {
				// Directory may not exist yet.
			}
			ledger.usedBytes = total;
			ledger.reconciled = true;
		}
		if (ledger.usedBytes + ledger.reservedBytes + bytes > quota) {
			// Reconcile once against disk in case callers unlinked files directly.
			let total = 0;
			const scanDir =
				!opts.flat && rawSession
					? path.join(root, safeSessionDir || "id")
					: root;
			try {
				for (const entry of readdirSync(scanDir, { withFileTypes: true })) {
					if (!entry.isFile()) continue;
					try {
						const st = lstatSync(path.join(scanDir, entry.name));
						if (st.isFile()) total += st.size;
					} catch {
						// Ignore concurrently removed files.
					}
				}
			} catch {
				// Directory may not exist yet.
			}
			ledger.usedBytes = total;
			ledger.reconciled = true;
		}
		if (ledger.usedBytes + ledger.reservedBytes + bytes > quota) {
			return {
				allowed: false,
				error: `session spill quota exceeded (${ledger.usedBytes + ledger.reservedBytes + bytes} > ${quota})`,
			};
		}
		ledger.reservedBytes += bytes;
		return { allowed: true };
	}
	if (action === "commit") {
		ledger.reservedBytes = Math.max(0, ledger.reservedBytes - bytes);
		ledger.usedBytes += bytes;
		return { allowed: true };
	}
	ledger.reservedBytes = Math.max(0, ledger.reservedBytes - bytes);
	return { allowed: true };
}

/**
 * Create missing directories with mode 0700 (never chmod existing shared dirs),
 * write temp file exclusively with mode 0600, and publish without silent overwrite
 * when exclusive=true.
 */
export function publishExclusive(
	filePath: string,
	data: Buffer | string,
	opts?: { readonly exclusive?: boolean; readonly rootDir?: string },
): void {
	const dir = path.dirname(filePath);
	const missingDirs: string[] = [];
	let cur = dir;
	while (true) {
		try {
			lstatSync(cur);
			break;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "ENOENT") throw err;
			missingDirs.push(cur);
			const parent = path.dirname(cur);
			if (parent === cur) break;
			cur = parent;
		}
	}
	for (let i = missingDirs.length - 1; i >= 0; i -= 1) {
		const target = missingDirs[i];
		if (!target) continue;
		try {
			mkdirSync(target, { mode: DIR_MODE });
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw err;
		}
	}

	tmpCounter += 1;
	const nonce = randomBytes(4).toString("hex");
	const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${tmpCounter}-${nonce}`;
	const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
	let tmpCreated = false;
	let published = false;
	let fd: number | null = null;
	try {
		fd = openSync(
			tmp,
			fsConstants.O_WRONLY |
				fsConstants.O_CREAT |
				fsConstants.O_EXCL |
				O_NOFOLLOW,
			FILE_MODE,
		);
		tmpCreated = true;
		fchmodSync(fd, FILE_MODE);
		let written = 0;
		while (written < buf.length) {
			const n = writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) {
				throw new Error("short write while creating spill temp file");
			}
			written += n;
		}
		closeSync(fd);
		fd = null;

		if (opts?.exclusive === true) {
			linkSync(tmp, filePath);
			published = true;
			try {
				unlinkSync(tmp);
			} catch {
				// Never roll back an already published target on temp cleanup failure.
			}
		} else {
			renameSync(tmp, filePath);
			published = true;
		}
	} catch (err) {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close failure during rollback.
			}
		}
		if (tmpCreated && !published) {
			try {
				unlinkSync(tmp);
			} catch {
				// Ignore cleanup errors for uncommitted temp file.
			}
		}
		throw err;
	}
}

/**
 * Same-directory temp write + POSIX link(2)/rename(2) for crash-atomic path
 * visibility. Exclusive mode never downgrades to overwriting rename(2).
 */
export function atomicSpillBytes(
	filePath: string,
	data: Buffer | string,
	opts?: { readonly exclusive?: boolean },
): void {
	publishExclusive(filePath, data, opts);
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
	readonly sessionQuotaBytes?: number;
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
		const hostRoot = path.resolve(opts.spillDir.trim());
		const sessionKey = opts.sessionId?.trim() || "";
		const quotaCheck = enforceSessionQuota({
			spillDir: hostRoot,
			...(sessionKey ? { sessionId: sessionKey } : {}),
			...(opts.flat !== undefined ? { flat: opts.flat } : {}),
			bytes: rawBuf.length,
			action: "reserve",
			...(opts.sessionQuotaBytes !== undefined
				? { quotaBytes: opts.sessionQuotaBytes }
				: {}),
		});
		if (!quotaCheck.allowed) {
			error = quotaCheck.error ?? "session spill quota exceeded";
		} else {
			let committed = false;
			for (let attempt = 0; attempt < 4; attempt += 1) {
				const suffix =
					attempt === 0 && opts.uniqueSuffix
						? opts.uniqueSuffix
						: makeSpillUniqueSuffix();
				paths = resolveSpillPaths({
					spillDir: hostRoot,
					...(opts.displayDir ? { displayDir: opts.displayDir } : {}),
					...(sessionKey ? { sessionId: sessionKey } : {}),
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
					committed = true;
					enforceSessionQuota({
						spillDir: hostRoot,
						...(sessionKey ? { sessionId: sessionKey } : {}),
						...(opts.flat !== undefined ? { flat: opts.flat } : {}),
						bytes: rawBuf.length,
						action: "commit",
					});
					// Record ownership metadata in-memory and in append-only 0600 manifest.
					try {
						const fd = openSync(
							paths.hostPath,
							fsConstants.O_RDONLY | O_NOFOLLOW,
						);
						try {
							const st = fstatSync(fd);
							const entry: SpillManifestEntry = {
								hostPath: path.resolve(paths.hostPath),
								displayPtr: paths.displayPtr,
								sessionId: sessionKey,
								dev: st.dev,
								ino: st.ino,
								size: st.size,
								sha256: createHash("sha256").update(rawBuf).digest("hex"),
								flat: opts.flat === true,
							};
							let rootMap = manifestCache.get(hostRoot);
							if (!rootMap) {
								rootMap = new Map();
								manifestCache.set(hostRoot, rootMap);
							}
							rootMap.set(entry.hostPath, entry);
							pathMetaCache.set(entry.hostPath, {
								root: hostRoot,
								sessionKey: sessionKey || "__default__",
								size: st.size,
								createdByProcess: true,
							});
							const manifestDir = path.join(os.tmpdir(), MANIFEST_DIR_NAME);
							try {
								mkdirSync(manifestDir, { mode: DIR_MODE });
							} catch (dirErr) {
								if ((dirErr as NodeJS.ErrnoException)?.code !== "EEXIST") {
									throw dirErr;
								}
							}
							const manifestKey = createHash("sha256")
								.update(hostRoot)
								.digest("hex")
								.slice(0, 16);
							const manifestPath = path.join(
								manifestDir,
								`${manifestKey}.jsonl`,
							);
							const mfd = openSync(
								manifestPath,
								fsConstants.O_WRONLY |
									fsConstants.O_CREAT |
									fsConstants.O_APPEND |
									O_NOFOLLOW,
								FILE_MODE,
							);
							try {
								fchmodSync(mfd, FILE_MODE);
								const line = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
								let pos = 0;
								while (pos < line.length) {
									const n = writeSync(mfd, line, pos, line.length - pos);
									if (n <= 0) break;
									pos += n;
								}
							} finally {
								closeSync(mfd);
							}
						} finally {
							closeSync(fd);
						}
					} catch (manifestErr) {
						// Fail closed if ownership manifest cannot be persisted.
						try {
							unlinkSync(paths.hostPath);
						} catch {
							// Ignore rollback error.
						}
						writtenHostPath = null;
						status = "failed";
						error =
							manifestErr instanceof Error
								? `manifest write failed: ${manifestErr.message}`
								: `manifest write failed: ${String(manifestErr)}`;
						const ledgerKey = `${hostRoot}\0${sessionKey || "__default__"}`;
						const ledger = quotaLedgers.get(ledgerKey);
						if (ledger) {
							ledger.usedBytes = Math.max(0, ledger.usedBytes - rawBuf.length);
						}
					}
					break;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					error = err instanceof Error ? err.message : String(err);
					if (code !== "EEXIST") {
						break;
					}
				}
			}
			if (!committed) {
				enforceSessionQuota({
					spillDir: hostRoot,
					...(sessionKey ? { sessionId: sessionKey } : {}),
					...(opts.flat !== undefined ? { flat: opts.flat } : {}),
					bytes: rawBuf.length,
					action: "release",
				});
			}
		}
	}

	const anchors = opts.anchors ? [...opts.anchors].slice(0, 12) : [];
	const restore = encodeRestore(paths.displayPtr, anchors[0]);
	const rawSig = (opts.cmdSig ?? "").replace(/\s+/g, " ").trim();
	const sigCps = Array.from(rawSig);
	const cmdSig = sigCps.length > 120 ? sigCps.slice(0, 120).join("") : rawSig;
	const record: CtxPtrRecord = {
		ctx_ptr: true,
		ptr: paths.displayPtr,
		bytes: rawBuf.length,
		est_tok: Math.max(0, Math.round(opts.estTok)),
		gz_ratio: Number(opts.gzRatio.toFixed(4)),
		uniq_line_ratio: Number(opts.uniqLineRatio.toFixed(4)),
		entropy: Number(opts.entropy.toFixed(4)),
		exit_code: opts.exitCode ?? 0,
		cmd_sig: cmdSig,
		anchors,
		restore: restore.cmd,
		restore_argv: restore.argv,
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
	const resolved = path.resolve(hostPath);
	const meta = pathMetaCache.get(resolved);
	try {
		unlinkSync(resolved);
	} catch {
		// Ignore missing/already-removed spill files.
	}
	if (meta) {
		pathMetaCache.delete(resolved);
		const rootMap = manifestCache.get(meta.root);
		if (rootMap) {
			rootMap.delete(resolved);
		}
		const ledger = quotaLedgers.get(`${meta.root}\0${meta.sessionKey}`);
		if (ledger) {
			ledger.usedBytes = Math.max(0, ledger.usedBytes - meta.size);
		}
		try {
			const manifestKey = createHash("sha256")
				.update(meta.root)
				.digest("hex")
				.slice(0, 16);
			const manifestPath = path.join(
				os.tmpdir(),
				MANIFEST_DIR_NAME,
				`${manifestKey}.jsonl`,
			);
			appendFileSync(
				manifestPath,
				`${JSON.stringify({ hostPath: resolved, deleted: true })}\n`,
				{ mode: FILE_MODE },
			);
		} catch {
			// Ignore tombstone write failure during cleanup.
		}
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
		restore_argv?: readonly string[];
	} = {
		...record,
		anchors: [...record.anchors],
		...(record.restore_argv ? { restore_argv: [...record.restore_argv] } : {}),
	};

	const buildRestore = (
		anchors: readonly string[],
		ptr: string,
	): { readonly argv: readonly string[]; readonly cmd: string } =>
		encodeRestore(ptr, anchors[0]);

	let headerLine = JSON.stringify(cur);
	while (Buffer.byteLength(headerLine, "utf8") > maxHeaderBytes) {
		if (cur.anchors.length > 0) {
			cur.anchors.pop();
			if (cur.restore.length > 0 || cur.restore_argv !== undefined) {
				const next = buildRestore(cur.anchors, cur.ptr);
				cur.restore = next.cmd;
				if (cur.restore_argv !== undefined) {
					cur.restore_argv = next.argv;
				}
			}
		} else if (cur.cmd_sig.length > 0) {
			const cps = Array.from(cur.cmd_sig);
			cur.cmd_sig =
				cps.length <= 16
					? ""
					: cps.slice(0, Math.floor(cps.length / 2)).join("");
		} else if (cur.restore_argv !== undefined) {
			delete cur.restore_argv;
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
): { readonly hostRoot: string; readonly candidate: string } | null {
	const displayBase = opts.displayDir?.trim().replace(/\/+$/, "") || "";
	const spillBase = opts.spillDir?.trim() || "";
	if (!ptr.ptr || typeof ptr.ptr !== "string") return null;

	let hostRoot: string;
	let candidate: string;

	if (displayBase) {
		if (!spillBase) return null;
		const prefix = `${displayBase}/`;
		if (!ptr.ptr.startsWith(prefix)) return null;
		const rel = ptr.ptr.slice(prefix.length);
		if (!rel || path.isAbsolute(rel)) return null;
		hostRoot = path.resolve(spillBase);
		candidate = path.resolve(hostRoot, rel);
	} else {
		hostRoot = path.resolve(
			spillBase || path.join(os.tmpdir(), "pi-adafastfailcpt"),
		);
		if (path.isAbsolute(ptr.ptr)) {
			candidate = path.resolve(ptr.ptr);
		} else {
			const direct = path.resolve(ptr.ptr);
			if (direct.startsWith(`${hostRoot}${path.sep}`)) {
				candidate = direct;
			} else {
				candidate = path.resolve(hostRoot, ptr.ptr);
			}
		}
	}

	// Strictly confine resolved path inside hostRoot.
	if (!candidate.startsWith(`${hostRoot}${path.sep}`)) {
		return null;
	}

	// Reject any symlink component inside hostRoot down to candidate.
	try {
		const rootStat = lstatSync(hostRoot);
		if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
		const rel = path.relative(hostRoot, candidate);
		const parts = rel.split(path.sep).filter(Boolean);
		let cur = hostRoot;
		for (const part of parts) {
			cur = path.join(cur, part);
			const st = lstatSync(cur);
			if (st.isSymbolicLink()) return null;
		}
	} catch {
		return null;
	}

	return { hostRoot, candidate };
}

function openOwnedSpill(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly sessionId?: string;
		readonly maxReadBytes?: number;
	} = {},
): {
	readonly buf: Buffer;
	readonly size: number;
	readonly hostPath: string;
} | null {
	const resolved = resolveReadableSpillPath(ptr, opts);
	if (!resolved) return null;
	const { hostRoot, candidate } = resolved;

	// Lookup manifest entry (memory first, then append-only manifest on disk).
	let rootMap = manifestCache.get(hostRoot);
	let entry = rootMap?.get(candidate);
	if (!entry) {
		try {
			const manifestKey = createHash("sha256")
				.update(hostRoot)
				.digest("hex")
				.slice(0, 16);
			const manifestPath = path.join(
				os.tmpdir(),
				MANIFEST_DIR_NAME,
				`${manifestKey}.jsonl`,
			);
			const mfd = openSync(manifestPath, fsConstants.O_RDONLY | O_NOFOLLOW);
			let raw = "";
			try {
				const mst = fstatSync(mfd);
				if (mst.isFile() && mst.size <= 16 * 1024 * 1024) {
					raw = readFileSync(mfd, "utf8");
				}
			} finally {
				closeSync(mfd);
			}
			const loaded = new Map<string, SpillManifestEntry>();
			for (const line of raw.split("\n")) {
				if (!line) continue;
				try {
					const parsed = JSON.parse(line) as Partial<SpillManifestEntry>;
					if (typeof parsed.hostPath !== "string") continue;
					if (parsed.deleted === true) {
						loaded.delete(parsed.hostPath);
					} else if (
						typeof parsed.dev === "number" &&
						typeof parsed.ino === "number" &&
						typeof parsed.size === "number" &&
						typeof parsed.sha256 === "string" &&
						typeof parsed.sessionId === "string" &&
						typeof parsed.displayPtr === "string"
					) {
						loaded.set(parsed.hostPath, parsed as SpillManifestEntry);
					}
				} catch {
					// Ignore malformed trailing line.
				}
			}
			rootMap = loaded;
			manifestCache.set(hostRoot, rootMap);
			entry = rootMap.get(candidate);
		} catch {
			return null;
		}
	}

	if (!entry || entry.deleted === true) return null;
	if (entry.displayPtr !== ptr.ptr) return null;
	const reqSession = opts.sessionId?.trim();
	if (reqSession && entry.sessionId !== reqSession) return null;

	const maxReadBytes = opts.maxReadBytes ?? 8 * 1024 * 1024;
	let fd: number;
	try {
		fd = openSync(candidate, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return null;
		if (st.dev !== entry.dev || st.ino !== entry.ino) return null;
		if (st.size !== entry.size) return null;
		if (ptr.bytes > 0 && st.size !== ptr.bytes) return null;
		if (st.size > maxReadBytes) return null;

		const buf = Buffer.allocUnsafe(st.size);
		let totalRead = 0;
		while (totalRead < st.size) {
			const n = readSync(fd, buf, totalRead, st.size - totalRead, totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		if (totalRead !== st.size) return null;
		const digest = createHash("sha256").update(buf).digest("hex");
		if (digest !== entry.sha256) return null;
		return { buf, size: st.size, hostPath: candidate };
	} catch {
		return null;
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close error.
		}
	}
}

export function verifyExistingSpillReadable(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly sessionId?: string;
		readonly skipDiskWrite?: boolean;
	} = {},
): boolean {
	if (opts.skipDiskWrite === true) return true;
	return openOwnedSpill(ptr, opts) !== null;
}

export function readSpillTextIfReadable(
	ptr: CtxPtrRecord,
	opts: {
		readonly spillDir?: string;
		readonly displayDir?: string;
		readonly sessionId?: string;
		readonly maxReadBytes?: number;
	} = {},
): string | null {
	const opened = openOwnedSpill(ptr, opts);
	if (!opened) return null;
	return opened.buf.toString("utf8");
}

/**
 * Independent contract for host-owned fullOutputPath files (e.g. Pi codemode).
 * Opens directly with O_NOFOLLOW, verifies regular file via fstat on the same fd,
 * and reads at most maxBytes from the tail on a UTF-8 boundary.
 */
export function readTailTextIfReadable(
	filePath: string,
	maxBytes = 65_536,
): string | null {
	const trimmed = filePath.trim();
	if (!trimmed || !path.isAbsolute(trimmed)) return null;
	const candidate = path.resolve(trimmed);
	const cap =
		Number.isFinite(maxBytes) && maxBytes > 0 ? Math.trunc(maxBytes) : 65_536;
	let fd: number;
	try {
		fd = openSync(candidate, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	} catch {
		return null;
	}
	try {
		const st = fstatSync(fd);
		if (!st.isFile()) return null;
		if (st.size === 0) return "";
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
	} catch {
		return null;
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close error.
		}
	}
}
