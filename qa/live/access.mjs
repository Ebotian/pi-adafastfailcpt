import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const spillMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "spill.js")).href
	);
	let samples = 0;

	// 1. Pre-existing shared directory mode MUST NOT be changed.
	const sharedParent = path.join(workDir, "shared-parent");
	fs.mkdirSync(sharedParent, { mode: 0o755 });
	fs.chmodSync(sharedParent, 0o755);
	const beforeMode = fs.statSync(sharedParent).mode & 0o777;

	const prevUmask = process.umask(0o022);
	let written;
	try {
		const subDir = path.join(sharedParent, "spillroot");
		written = spillMod.buildCtxPtrRecord({
			rawData: "hello world line 1\nneedle $(echo PWNED) 'quote'\nline 3\n",
			turnIndex: 1,
			callId: "acc1",
			spillDir: subDir,
			sessionId: "sess_a",
			estTok: 20,
			gzRatio: 0.5,
			uniqLineRatio: 1,
			entropy: 0.7,
			anchors: ["needle $(echo PWNED) 'quote'"],
		});
		assert.equal(written.status, "written");
		assert.ok(written.writtenHostPath);

		// New spill root, session dir, and file must be 0700 / 0600 even under umask 022.
		assert.equal(fs.statSync(subDir).mode & 0o777, 0o700, "subDir mode 0700");
		assert.equal(
			fs.statSync(path.dirname(written.writtenHostPath)).mode & 0o777,
			0o700,
			"session dir mode 0700",
		);
		assert.equal(
			fs.statSync(written.writtenHostPath).mode & 0o777,
			0o600,
			"spill file mode 0600",
		);
		assert.equal(
			fs.statSync(sharedParent).mode & 0o777,
			beforeMode,
			"pre-existing parent mode must be untouched",
		);
		samples += 4;

		// 2. Same-session read succeeds; cross-session read fails.
		assert.equal(
			spillMod.verifyExistingSpillReadable(written.record, {
				spillDir: subDir,
				sessionId: "sess_a",
			}),
			true,
		);
		assert.equal(
			spillMod.verifyExistingSpillReadable(written.record, {
				spillDir: subDir,
				sessionId: "sess_b",
			}),
			false,
		);
		assert.equal(
			spillMod.readSpillTextIfReadable(written.record, {
				spillDir: subDir,
				sessionId: "sess_b",
			}),
			null,
		);
		samples += 3;

		// 3. Flat mode still enforces session ownership.
		const flatWritten = spillMod.buildCtxPtrRecord({
			rawData: "flat secret",
			turnIndex: 1,
			callId: "flat1",
			spillDir: subDir,
			sessionId: "owner_1",
			flat: true,
			estTok: 5,
			gzRatio: 1,
			uniqLineRatio: 1,
			entropy: 1,
		});
		assert.equal(flatWritten.status, "written");
		assert.equal(
			spillMod.readSpillTextIfReadable(flatWritten.record, {
				spillDir: subDir,
				sessionId: "owner_1",
			}),
			"flat secret",
		);
		assert.equal(
			spillMod.readSpillTextIfReadable(flatWritten.record, {
				spillDir: subDir,
				sessionId: "other_2",
			}),
			null,
		);
		samples += 2;

		// 4. Outside-root absolute path rejected even if readable.
		const outside = path.join(workDir, "outside.log");
		fs.writeFileSync(outside, "outside secret", { mode: 0o600 });
		assert.equal(
			spillMod.verifyExistingSpillReadable(
				{ ...written.record, ptr: outside, bytes: 14 },
				{ spillDir: subDir },
			),
			false,
		);
		assert.equal(
			spillMod.readSpillTextIfReadable(
				{ ...written.record, ptr: outside, bytes: 14 },
				{ spillDir: subDir },
			),
			null,
		);
		samples += 2;

		// 5. Symlink rejected.
		const symPath = path.join(subDir, "sess_a", "sym.log");
		fs.symlinkSync(outside, symPath);
		assert.equal(
			spillMod.readSpillTextIfReadable(
				{ ...written.record, ptr: symPath, bytes: 14 },
				{ spillDir: subDir, sessionId: "sess_a" },
			),
			null,
		);
		samples += 1;

		// 6. Unauthenticated legacy header pointing to existing file inside root rejected.
		const unauth = path.join(subDir, "sess_a", "legacy.log");
		fs.writeFileSync(unauth, "legacy data", { mode: 0o600 });
		assert.equal(
			spillMod.verifyExistingSpillReadable(
				{ ...written.record, ptr: unauth, bytes: 11 },
				{ spillDir: subDir, sessionId: "sess_a" },
			),
			false,
		);
		samples += 1;

		// 7. Same-size replacement detected via dev/ino/sha256.
		const victim = spillMod.buildCtxPtrRecord({
			rawData: "ORIG1234",
			turnIndex: 1,
			callId: "swap1",
			spillDir: subDir,
			sessionId: "sess_a",
			estTok: 4,
			gzRatio: 1,
			uniqLineRatio: 1,
			entropy: 1,
		});
		assert.equal(victim.status, "written");
		const origPath = victim.writtenHostPath;
		const swapTmp = `${origPath}.swap`;
		fs.writeFileSync(swapTmp, "EVIL5678", { mode: 0o600 });
		fs.renameSync(swapTmp, origPath);
		assert.equal(
			spillMod.readSpillTextIfReadable(victim.record, {
				spillDir: subDir,
				sessionId: "sess_a",
			}),
			null,
			"same-size replacement must be rejected",
		);
		samples += 1;

		// 8. FIFO non-regular file rejected without blocking.
		const fifoPath = path.join(subDir, "sess_a", "pipe.log");
		const mkfifo = spawnSync("mkfifo", [fifoPath]);
		if (mkfifo.status === 0) {
			assert.equal(
				spillMod.readTailTextIfReadable(fifoPath, 1024),
				null,
				"FIFO must be rejected",
			);
			samples += 1;
		}

		// 9. Restore argv executes literally with spaces, quotes, $(), and no <pat>.
		const anchorWithSpecial = "needle $(echo PWNED) 'quote'";
		const spaceDir = path.join(workDir, "dir with spaces");
		const spaced = spillMod.buildCtxPtrRecord({
			rawData: `line 1\n${anchorWithSpecial}\nline 3\n`,
			turnIndex: 1,
			callId: "sp1",
			spillDir: spaceDir,
			sessionId: "s_sp",
			estTok: 15,
			gzRatio: 0.5,
			uniqLineRatio: 1,
			entropy: 0.7,
			anchors: [anchorWithSpecial],
		});
		assert.ok(spaced.record.restore_argv);
		assert.ok(!spaced.record.restore.includes("<pat>"));
		const [bin, ...args] = spaced.record.restore_argv;
		const rgOut = spawnSync(bin, args, { encoding: "utf8" });
		assert.equal(rgOut.status, 0, rgOut.stderr);
		assert.ok(rgOut.stdout.includes(anchorWithSpecial));
		assert.ok(!rgOut.stdout.includes("2:needle PWNED"));
		samples += 1;

		// 10. Empty anchor restore uses safe range read (sed), never <pat>.
		const noAnchor = spillMod.encodeRestore(spaced.writtenHostPath);
		assert.ok(!noAnchor.cmd.includes("<pat>"));
		const sedOut = spawnSync(noAnchor.argv[0], noAnchor.argv.slice(1), {
			encoding: "utf8",
		});
		assert.equal(sedOut.status, 0, sedOut.stderr);
		assert.ok(sedOut.stdout.includes("line 1"));
		samples += 1;

		// 11. Leading dash anchor stays literal after `--`.
		const dashAnchor = spillMod.encodeRestore(spaced.writtenHostPath, "-e");
		assert.equal(dashAnchor.argv[3], "--");
		assert.equal(dashAnchor.argv[4], "-e");
		samples += 1;
	} finally {
		process.umask(prevUmask);
	}

	return {
		samples,
		metrics: {
			dir_mode: "0700",
			file_mode: "0600",
			parent_preserved: true,
			cross_session_blocked: true,
			swap_detected: true,
			restore_literal_ok: true,
		},
	};
}
