import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type BashOperationsLike,
	formatCodemodeSummary,
	formatTimeoutReceipt,
	guardCodemodeCall,
	type LivenessEvent,
	PROGRAM_TIMEOUT_TAIL_BYTES,
	patchCodemodeOptions,
	wrapBashOperations,
} from "../src/engines/watchdog.ts";

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function createDetachedSubprocessOps(): BashOperationsLike {
	return {
		exec: (command, cwd, { onData, signal }) =>
			new Promise((resolve, reject) => {
				const child = spawn("bash", ["-c", command], {
					cwd,
					detached: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
				let abortedBySignal = false;
				let killTimer: ReturnType<typeof setTimeout> | undefined;

				const killGroup = (): void => {
					const pid = child.pid;
					if (!pid) return;
					try {
						process.kill(-pid, "SIGTERM");
					} catch {
						// Already exited.
					}
					killTimer = setTimeout(() => {
						try {
							process.kill(-pid, "SIGKILL");
						} catch {
							// Already exited.
						}
					}, 2_000);
					killTimer.unref();
				};

				const onAbort = (): void => {
					abortedBySignal = true;
					killGroup();
				};
				signal?.addEventListener("abort", onAbort, { once: true });

				child.stdout?.on("data", (chunk: Buffer) => onData(chunk));
				child.stderr?.on("data", (chunk: Buffer) => onData(chunk));
				child.on("error", (err) => {
					if (killTimer) clearTimeout(killTimer);
					signal?.removeEventListener("abort", onAbort);
					reject(err);
				});
				child.on("close", (code, sig) => {
					if (killTimer) clearTimeout(killTimer);
					signal?.removeEventListener("abort", onAbort);
					if (abortedBySignal) {
						reject(new Error("aborted"));
						return;
					}
					resolve({ exitCode: code ?? (sig ? 128 : 1) });
				});
			}),
	};
}

describe("streaming bash watchdog and codemode deadline guard", () => {
	test("terminates silent grandchild tree with exit_code=124, 0 orphan PIDs, tail<=2048B, and temp disk ptr", async () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-wdg-"));
		const pidFile = path.join(tmpDir, "grandchild.pid");
		try {
			const notices: Array<LivenessEvent | null> = [];
			const wrapped = wrapBashOperations(createDetachedSubprocessOps(), {
				strictness: 0.9,
				spillDir: tmpDir,
				getTurnIndex: () => 2,
				tickIntervalMs: 50,
				policyOverride: {
					priorMeanMs: 50,
					priorStdMs: 80,
					minSigmaMs: 50,
					phiCrit: 1.5,
				},
				onLiveness: (e) => notices.push(e),
			});

			const chunks: Buffer[] = [];
			const cmd = `python3 -c 'import os, subprocess, sys; sys.stdout.write("X"*3000 + "TAIL_END_MARKER\\n"); sys.stdout.flush(); p = subprocess.Popen([sys.executable, "-c", "import signal; signal.pause()"]); open(${JSON.stringify(pidFile)}, "w").write(str(p.pid)); p.wait()'`;

			const res = await wrapped.exec(cmd, tmpDir, {
				onData: (b) => chunks.push(b),
			});

			expect(res.exitCode).toBe(124);
			expect(existsSync(pidFile)).toBe(true);
			const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
			expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
			expect(isPidAlive(grandchildPid)).toBe(false);

			const combined = Buffer.concat(chunks).toString("utf8");
			const lastLine = combined.trim().split("\n").at(-1) ?? "";
			const receipt = JSON.parse(lastLine) as {
				domain: string;
				timed_out: boolean;
				exit_code: number;
				tail: string;
				ptr: string | null;
			};
			expect(receipt.domain).toBe("program");
			expect(receipt.timed_out).toBe(true);
			expect(receipt.exit_code).toBe(124);
			expect(receipt.tail).toContain("TAIL_END_MARKER");
			expect(Buffer.byteLength(receipt.tail, "utf8")).toBeLessThanOrEqual(
				PROGRAM_TIMEOUT_TAIL_BYTES,
			);
			expect(receipt.ptr).not.toBeNull();
			if (receipt.ptr) {
				expect(existsSync(receipt.ptr)).toBe(true);
				expect(readFileSync(receipt.ptr, "utf8")).toContain("TAIL_END_MARKER");
			}
			expect(notices.some((n) => n?.phase === "terminate")).toBe(true);
			expect(notices.at(-1)).toBeNull();
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("patches codemode script options and summarizes timeout nested calls", () => {
		const patched = patchCodemodeOptions(
			'return await tools.bash({command:"id"});',
			90_000,
		);
		expect(patched.split("\n")[0]).toBe('// @options: {"timeout_ms":90000}');

		const clamped = patchCodemodeOptions(
			'// @options: {"max_output_tokens":1000,"timeout_ms":500000}\nreturn 1;',
			90_000,
		);
		expect(clamped).toBe(
			'// @options: {"max_output_tokens":1000,"timeout_ms":90000}\nreturn 1;',
		);

		const malformed = "// @options: {broken\nreturn 1;";
		expect(patchCodemodeOptions(malformed, 90_000)).toBe(malformed);

		const guard = guardCodemodeCall({ maxTimeoutMs: 45_000 });
		expect(guard.patchScript("return 1;")).toBe(
			'// @options: {"timeout_ms":45000}\nreturn 1;',
		);
		const summary = guard.summarizeTimeout(
			{ calls: [{ id: "c1", name: "bash", status: "ok", durationMs: 120 }] },
			"Script timed out after 45000ms",
			true,
		);
		expect(summary).not.toBeNull();
		expect(formatCodemodeSummary({})).toBeNull();
		expect(
			guard.summarizeTimeout({ calls: [{ id: "c1" }] }, "ok", false),
		).toBeNull();

		const receipt = formatTimeoutReceipt({
			elapsedMs: 1234,
			rawOutput: Buffer.from("short", "utf8"),
			reason: "hard_cap",
		});
		expect(receipt.exit_code).toBe(124);
		expect(receipt.ptr).toBeNull();
	});
});
