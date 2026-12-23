import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { B_CAP, B_MIN, deriveCtxPolicy, W_REF } from "../src/core/config.ts";
import {
	admitMixedToolBlocks,
	admitToolOutput,
	assembleSpillView,
	B_DEREF,
	buildInlineDigest,
	collectOutputAnchors,
	computeAdmitBudget,
	isSpillDerefCommand,
	shouldBypassNested,
} from "../src/engines/admission.ts";

describe("continuous occupancy-entropy Pass-by-Pointer admission", () => {
	test("monotonic budget <= 64 KiB, nested bypass, crash-atomic spill, and UTF-8 safety", () => {
		const dsPolicy = deriveCtxPolicy({
			contextWindow: 1_000_000,
			cost: { input: 1, cacheRead: 0.02 },
			pressure: 0.5,
		});
		const localPolicy = deriveCtxPolicy({
			contextWindow: 131_072,
			cost: { input: 0, cacheRead: 0 },
			pressure: 0.5,
		});

		expect(shouldBypassNested("parent-1")).toBe(true);
		expect(shouldBypassNested(undefined)).toBe(false);
		expect(shouldBypassNested("")).toBe(false);

		const bHighH = computeAdmitBudget(dsPolicy, 0.2, 0.9);
		const bLowH = computeAdmitBudget(dsPolicy, 0.2, 0.15);
		const bHighU = computeAdmitBudget(dsPolicy, 0.9, 0.9);
		const bLocal = computeAdmitBudget(localPolicy, 0.2, 0.9);
		expect(bHighH).toBeGreaterThan(bLowH);
		expect(bHighH).toBeGreaterThan(bHighU);
		expect(bHighH).toBeGreaterThan(bLocal);
		expect(bHighH).toBeLessThanOrEqual(B_CAP);
		expect(bLowH).toBeGreaterThanOrEqual(B_MIN);

		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-adm-"));
		try {
			const payload =
				"INFO polling 0x401234 /srv/app/main.ts 你好🚀\n".repeat(1600) +
				"ERROR segfault at 0xdeadbeef\n";

			const nested = admitToolOutput({
				rawText: payload,
				turnIndex: 1,
				callId: "nested-1",
				parentToolCallId: "parent-0",
				policy: localPolicy,
				occupancy: 0.8,
				spillDir: tmpDir,
			});
			expect(nested.bypassed).toBe(true);
			expect(nested.spilled).toBe(false);
			expect(nested.text).toBe(payload);
			expect(nested.kv_reprefill_tok).toBe(0);

			const admitted = admitToolOutput({
				rawText: payload,
				turnIndex: 4,
				callId: "call/42",
				policy: localPolicy,
				occupancy: 0.65,
				spillDir: tmpDir,
			});
			expect(admitted.spilled).toBe(true);
			expect(admitted.folded).toBe(true);
			expect(admitted.kv_reprefill_tok).toBe(0);
			expect(Buffer.byteLength(admitted.text, "utf8")).toBeLessThanOrEqual(
				admitted.budgetBytes,
			);
			expect(admitted.text).not.toContain("\uFFFD");
			expect(admitted.text).toContain("[hoisted_errors:");
			expect(admitted.writtenHostPath).not.toBeNull();
			if (admitted.writtenHostPath) {
				expect(readFileSync(admitted.writtenHostPath, "utf8")).toBe(payload);
			}
			expect(readdirSync(tmpDir).some((f) => f.includes(".tmp-"))).toBe(false);

			expect(collectOutputAnchors(payload, 8)).toContain("0xdeadbeef");
			expect(
				Buffer.byteLength(
					buildInlineDigest(payload, 512, "\n...\n", true),
					"utf8",
				),
			).toBeLessThanOrEqual(512);
			expect(
				Buffer.byteLength(
					assembleSpillView({
						headerLine: '{"ctx_ptr":true}',
						rawText: payload,
						ptr: path.join(tmpDir, "t4_c.log"),
						rawBytes: Buffer.byteLength(payload, "utf8"),
						budgetBytes: 1024,
						shouldFold: true,
					}),
					"utf8",
				),
			).toBeLessThanOrEqual(1024);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("calibrates worst-case corner >= 16,384 B and enforces non-recursive 32,768 B deref cap", () => {
		const pol = deriveCtxPolicy({
			contextWindow: W_REF,
			cost: { input: 0, cacheRead: 0 },
			pressure: 0.35,
		});
		expect(computeAdmitBudget(pol, 0.35, 0.35)).toBe(16_457);
		expect(computeAdmitBudget(pol, 0.35, 0.35)).toBeGreaterThanOrEqual(16_384);
		expect(B_DEREF).toBe(32_768);

		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-deref-"));
		try {
			const displayDir = "/var/spool/cm-out";
			const srcPtr = `${displayDir}/t1_call1.log`;
			expect(isSpillDerefCommand(`cat ${srcPtr}`, displayDir, tmpDir)).toBe(
				true,
			);
			expect(
				isSpillDerefCommand(
					`rg -n foo ${srcPtr} | head -20`,
					displayDir,
					tmpDir,
				),
			).toBe(true);
			expect(
				isSpillDerefCommand(`echo hi > ${srcPtr}`, displayDir, tmpDir),
			).toBe(false);
			expect(
				isSpillDerefCommand("objdump -d /bin/ls", displayDir, tmpDir),
			).toBe(false);

			const exact32767 = "A".repeat(32_767);
			const exact32768 = "B".repeat(32_768);
			const exact32769 = "C".repeat(32_769);

			const r32767 = admitToolOutput({
				rawText: exact32767,
				turnIndex: 2,
				callId: "d1",
				policy: pol,
				occupancy: 0.5,
				cmdSig: srcPtr,
				spillDir: tmpDir,
				displayDir,
			});
			expect(r32767.spilled).toBe(false);
			expect(r32767.modified).toBe(false);
			expect(r32767.text).toBe(exact32767);

			const r32768 = admitToolOutput({
				rawText: exact32768,
				turnIndex: 2,
				callId: "d2",
				policy: pol,
				occupancy: 0.5,
				cmdSig: `cat ${srcPtr}`,
				spillDir: tmpDir,
				displayDir,
			});
			expect(r32768.spilled).toBe(false);
			expect(r32768.modified).toBe(false);
			expect(r32768.text).toBe(exact32768);

			const r32769Raw = admitToolOutput({
				rawText: exact32769,
				turnIndex: 2,
				callId: "d3",
				policy: pol,
				occupancy: 0.5,
				cmdSig: srcPtr,
				spillDir: tmpDir,
				displayDir,
			});
			expect(r32769Raw.spilled).toBe(false);
			expect(r32769Raw.modified).toBe(true);
			expect(r32769Raw.writtenHostPath).toBeNull();
			expect(Buffer.byteLength(r32769Raw.text, "utf8")).toBeLessThanOrEqual(
				B_DEREF,
			);
			expect(r32769Raw.text).toContain("deref_raw_slice");
			expect(r32769Raw.text).toContain(srcPtr);

			const r32769Tx = admitToolOutput({
				rawText: exact32769,
				turnIndex: 2,
				callId: "d4",
				policy: pol,
				occupancy: 0.5,
				cmdSig: `rg -n C ${srcPtr} | head -n 500`,
				spillDir: tmpDir,
				displayDir,
			});
			expect(r32769Tx.spilled).toBe(false);
			expect(r32769Tx.modified).toBe(true);
			expect(Buffer.byteLength(r32769Tx.text, "utf8")).toBeLessThanOrEqual(
				B_DEREF,
			);
			expect(r32769Tx.text).toContain("deref_transformed_preview");
			expect(r32769Tx.text).toContain(srcPtr);

			// Zero new spill files created during all deref reads.
			expect(readdirSync(tmpDir).length).toBe(0);

			// Mixed deref also avoids nested spill creation.
			const img = { type: "image", mimeType: "image/png", data: "AAAA" };
			const mixedDeref = admitMixedToolBlocks({
				blocks: [{ type: "text", text: exact32769 }, img],
				turnIndex: 2,
				callId: "dmix",
				policy: pol,
				occupancy: 0.5,
				cmdSig: srcPtr,
				spillDir: tmpDir,
				displayDir,
			});
			expect(mixedDeref.spilled).toBe(false);
			expect(mixedDeref.modified).toBe(true);
			expect(mixedDeref.writtenHostPaths).toEqual([]);
			expect(mixedDeref.blocks[1]).toEqual(img);
			expect(readdirSync(tmpDir).length).toBe(0);

			// Non-deref skipDiskWrite=false writes exact bytes to disk.
			const normal = admitToolOutput({
				rawText: exact32769,
				turnIndex: 3,
				callId: "n1",
				policy: pol,
				occupancy: 0.35,
				cmdSig: "objdump -d /bin/ls",
				spillDir: tmpDir,
				displayDir,
			});
			expect(normal.spilled).toBe(true);
			expect(normal.modified).toBe(true);
			expect(normal.writtenHostPath).not.toBeNull();
			if (normal.writtenHostPath) {
				expect(readFileSync(normal.writtenHostPath, "utf8")).toBe(exact32769);
			}
			expect(readdirSync(tmpDir).length).toBe(1);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("stratified pure-compute admission timing stays within SLA", () => {
		const pol = deriveCtxPolicy({
			contextWindow: W_REF,
			cost: { input: 0, cacheRead: 0 },
			pressure: 0.35,
		});
		const makeVaried = (bytes: number): string => {
			let seed = 0x12345678;
			const parts: string[] = [];
			let len = 0;
			while (len < bytes) {
				seed = (Math.imul(1_664_525, seed) + 1_013_904_223) >>> 0;
				const line = `L${len.toString(16)}_${seed.toString(36)}_val\n`;
				parts.push(line);
				len += line.length;
			}
			return parts.join("").slice(0, bytes);
		};
		const makeRepeated = (bytes: number): string =>
			"INFO polling 0x401000 status=ok\n"
				.repeat(Math.ceil(bytes / 32))
				.slice(0, bytes);
		const quantile = (sorted: readonly number[], q: number): number => {
			const idx = Math.min(
				sorted.length - 1,
				Math.max(0, Math.ceil(sorted.length * q) - 1),
			);
			return sorted[idx] ?? 0;
		};

		const measure = (label: string, text: string): number[] => {
			const run = (i: number) =>
				admitToolOutput({
					rawText: text,
					turnIndex: 1,
					callId: `${label}_${i}`,
					policy: pol,
					occupancy: 0.35,
					skipDiskWrite: true,
				});
			for (let i = 0; i < 50; i += 1) run(i);
			const samples: number[] = [];
			for (let i = 0; i < 250; i += 1) {
				const t0 = performance.now();
				run(i);
				samples.push(performance.now() - t0);
			}
			return samples.sort((a, b) => a - b);
		};

		const fast2k = measure("2k", makeRepeated(2_048));
		expect(quantile(fast2k, 0.5)).toBeLessThanOrEqual(1.0);
		expect(quantile(fast2k, 0.99)).toBeLessThanOrEqual(2.0);

		const groups = [
			{ size: 8_192, text: makeRepeated(8_192), name: "8k_rep" },
			{ size: 8_192, text: makeVaried(8_192), name: "8k_var" },
			{ size: 32_768, text: makeRepeated(32_768), name: "32k_rep" },
			{ size: 32_768, text: makeVaried(32_768), name: "32k_var" },
			{ size: 131_072, text: makeRepeated(131_072), name: "128k_rep" },
			{ size: 131_072, text: makeVaried(131_072), name: "128k_var" },
		];
		const pooled: number[] = [];
		const stats: Record<string, { med: number; p99: number }> = {};
		for (const g of groups) {
			const s = measure(g.name, g.text);
			const med = quantile(s, 0.5);
			const p99 = quantile(s, 0.99);
			stats[g.name] = {
				med: Number(med.toFixed(3)),
				p99: Number(p99.toFixed(3)),
			};
			if (g.size <= 32_768) {
				expect(med).toBeLessThanOrEqual(1.0);
				expect(p99).toBeLessThanOrEqual(2.0);
			} else {
				expect(med).toBeLessThanOrEqual(2.5);
				expect(p99).toBeLessThanOrEqual(4.0);
			}
			pooled.push(...s);
		}
		pooled.sort((a, b) => a - b);
		const pooledMed = quantile(pooled, 0.5);
		const pooledP99 = quantile(pooled, 0.99);
		console.info(
			JSON.stringify({
				bench: "admission_pure_compute",
				stats,
				pooled_med_ms: Number(pooledMed.toFixed(3)),
				pooled_p99_ms: Number(pooledP99.toFixed(3)),
			}),
		);
		expect(pooledMed).toBeLessThanOrEqual(1.0);
		expect(pooledP99).toBeLessThanOrEqual(3.0);
	});
});
