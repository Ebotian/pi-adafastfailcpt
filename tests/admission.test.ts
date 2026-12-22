import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { B_CAP, B_MIN, deriveCtxPolicy } from "../src/core/config.ts";
import {
	admitToolOutput,
	assembleSpillView,
	buildInlineDigest,
	collectOutputAnchors,
	computeAdmitBudget,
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
});
