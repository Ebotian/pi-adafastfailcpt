import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	B_0,
	B_CAP,
	B_MIN,
	clampUnit,
	deriveCtxPolicy,
	deriveFailFastPolicy,
	loadUserPluginConfig,
	parseUserPluginConfig,
	resolveRuntimeConfig,
	resolveUserConfigPath,
	sigmoid,
	W_REF,
} from "../src/core/config.ts";
import {
	computeEffectiveEntropy,
	computeGzRatio,
	computeUniqLineRatio,
	extractGenericAnchors,
	foldLowEntropyText,
	sliceUtf8HeadTail,
} from "../src/core/entropy.ts";
import {
	atomicSpillBytes,
	buildCtxPtrRecord,
	getDefaultSpillDir,
	resolveSpillPaths,
	sanitizeToken,
} from "../src/core/spill.ts";

describe("ctx_policy", () => {
	test("derives continuous (u_low, u_high, b_max) with piecewise kappa and interior monotonicity", () => {
		expect(clampUnit(-0.5)).toBe(0);
		expect(clampUnit(0.42)).toBe(0.42);
		expect(clampUnit(1.9)).toBe(1);
		expect(clampUnit(Number.NaN)).toBe(0);
		expect(sigmoid(0)).toBeCloseTo(0.5, 10);
		expect(sigmoid(1000)).toBe(1);
		expect(sigmoid(-1000)).toBe(0);

		const localZero = deriveCtxPolicy({
			contextWindow: W_REF,
			cost: { input: 0, cacheRead: 0 },
			pressure: 0.5,
		});
		expect(B_0).toBe(26_624);
		expect(localZero.kappa).toBe(0);
		expect(localZero.uHigh).toBeCloseTo(0.65, 6);
		expect(localZero.bMax).toBe(B_0);

		const lowPressLocal = deriveCtxPolicy({
			contextWindow: W_REF,
			cost: { input: 0, cacheRead: 0 },
			pressure: 0.35,
		});
		expect(lowPressLocal.bMax).toBe(29_020);
		expect(lowPressLocal.u0).toBeCloseTo(0.6625, 6);
		expect(lowPressLocal.uHigh).toBeCloseTo(0.674, 6);
		expect(Math.round(lowPressLocal.uHigh * W_REF)).toBe(88_343);
		const lowPressK09 = deriveCtxPolicy({
			contextWindow: W_REF,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.35,
		});
		expect(lowPressK09.uHigh).toBeCloseTo(0.674 + 0.08 * 0.9, 6);
		expect(Math.round(lowPressK09.uHigh * W_REF)).toBe(97_780);

		const negCost = deriveCtxPolicy({
			contextWindow: 1_000_000,
			cost: { input: -1, cacheRead: 0.5 },
			pressure: 0.5,
		});
		expect(negCost.kappa).toBe(0);

		const ds1m = deriveCtxPolicy({
			contextWindow: 1_000_000,
			cost: { input: 1.0, cacheRead: 0.02 },
			pressure: 0.5,
		});
		expect(ds1m.kappa).toBeCloseTo(0.98, 6);
		expect(ds1m.uHigh).toBeGreaterThan(localZero.uHigh);
		expect(ds1m.uHigh).toBeLessThanOrEqual(0.85);
		expect(ds1m.bMax).toBeGreaterThan(localZero.bMax);
		expect(ds1m.bMax).toBeLessThanOrEqual(B_CAP);

		const pLow = deriveCtxPolicy({
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.2,
		});
		const pMid = deriveCtxPolicy({
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.5,
		});
		const pHigh = deriveCtxPolicy({
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.8,
		});
		expect(pLow.uHigh).toBeGreaterThan(pMid.uHigh);
		expect(pMid.uHigh).toBeGreaterThan(pHigh.uHigh);
		expect(pLow.bMax).toBeGreaterThan(pMid.bMax);
		expect(pMid.bMax).toBeGreaterThan(pHigh.bMax);

		const kLow = deriveCtxPolicy({
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.9 },
			pressure: 0.5,
		});
		const kHigh = deriveCtxPolicy({
			contextWindow: 262_144,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.5,
		});
		expect(kHigh.uHigh).toBeGreaterThan(kLow.uHigh);

		const wSmall = deriveCtxPolicy({
			contextWindow: 32_768,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.5,
		});
		const wMid = deriveCtxPolicy({
			contextWindow: 131_072,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.5,
		});
		const wBig = deriveCtxPolicy({
			contextWindow: 1_000_000,
			cost: { input: 1, cacheRead: 0.1 },
			pressure: 0.5,
		});
		expect(wBig.uHigh).toBeGreaterThan(wMid.uHigh);
		expect(wMid.uHigh).toBeGreaterThan(wSmall.uHigh);
		expect(wBig.bMax).toBeGreaterThan(wMid.bMax);
		expect(wMid.bMax).toBeGreaterThan(wSmall.bMax);

		const extremeLow = deriveCtxPolicy({
			contextWindow: 4_096,
			cost: { input: 1, cacheRead: 1 },
			pressure: 1.0,
		});
		const extremeHigh = deriveCtxPolicy({
			contextWindow: 4_000_000,
			cost: { input: 1, cacheRead: 0 },
			pressure: 0.0,
		});
		expect(extremeLow.uHigh).toBeGreaterThanOrEqual(0.5);
		expect(extremeLow.bMax).toBeGreaterThanOrEqual(B_MIN);
		expect(extremeHigh.uHigh).toBeLessThanOrEqual(0.85);
		expect(extremeHigh.bMax).toBeLessThanOrEqual(B_CAP);

		const resolved = resolveRuntimeConfig({
			pressure: 0.7,
			model: { contextWindow: 1_000_000, cost: { input: 1, cacheRead: 0.02 } },
		});
		expect(resolved.ctx.pressure).toBe(0.7);
		expect(resolved.ctx.uLow).toBeLessThan(resolved.ctx.uHigh);
	});

	test("entropy folding and cross-platform atomic spill primitives satisfy bounds", () => {
		const rep =
			"INFO ok 0x401000 /srv/project/main.ts\n".repeat(200) +
			"ERROR fatal panic at 0xdeadbeef\n";
		const gz = computeGzRatio(rep);
		const uniq = computeUniqLineRatio(rep);
		const h = computeEffectiveEntropy(gz, uniq);
		expect(gz).toBeGreaterThan(0);
		expect(gz).toBeLessThan(0.2);
		expect(uniq).toBeLessThan(0.1);
		expect(h).toBeGreaterThanOrEqual(0.05);
		expect(h).toBeLessThanOrEqual(1);

		const folded = foldLowEntropyText(rep, 1024);
		expect(Buffer.byteLength(folded, "utf8")).toBeLessThanOrEqual(1024);
		expect(folded).toContain("[hoisted_errors:");
		expect(folded).toContain("0xdeadbeef");

		const cjk = "你好世界🚀".repeat(50);
		const sliced = sliceUtf8HeadTail(cjk, 60);
		expect(Buffer.byteLength(sliced, "utf8")).toBeLessThanOrEqual(60);
		expect(sliced).not.toContain("\uFFFD");

		const anchors = extractGenericAnchors(rep, 8);
		expect(anchors).toContain("0x401000");
		expect(anchors).toContain("0xdeadbeef");
		expect(anchors).toContain("/srv/project/main.ts");

		expect(getDefaultSpillDir()).toContain("pi-adafastfailcpt");

		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-spill-"));
		try {
			expect(sanitizeToken("../evil/id:1")).toBe("evil_id_1");
			const paths = resolveSpillPaths({
				spillDir: tmpDir,
				turnIndex: 3,
				callId: "call/7",
			});
			expect(paths.displayPtr).toStartWith(path.join(tmpDir, "t3_call_7_"));
			expect(paths.displayPtr).toEndWith(".log");

			const pColon = resolveSpillPaths({
				spillDir: tmpDir,
				turnIndex: 3,
				callId: "a:b",
			});
			const pSlash = resolveSpillPaths({
				spillDir: tmpDir,
				turnIndex: 3,
				callId: "a/b",
			});
			expect(pColon.displayPtr).not.toBe(pSlash.displayPtr);

			const mapped = resolveSpillPaths({
				spillDir: tmpDir,
				displayDir: "/custom/out",
				turnIndex: 4,
				callId: "c8",
			});
			expect(mapped.displayPtr).toStartWith("/custom/out/t4_c8_");
			expect(mapped.displayPtr).toEndWith(".log");

			const target = path.join(tmpDir, "direct.log");
			atomicSpillBytes(target, "hello atomic");
			expect(readFileSync(target, "utf8")).toBe("hello atomic");
			expect(readdirSync(tmpDir).some((f) => f.includes(".tmp-"))).toBe(false);

			const { record, writtenHostPath, status } = buildCtxPtrRecord({
				rawData: rep,
				turnIndex: 5,
				callId: "c9",
				spillDir: tmpDir,
				estTok: 1200,
				gzRatio: gz,
				uniqLineRatio: uniq,
				entropy: h,
				anchors,
			});
			expect(status).toBe("written");
			expect(writtenHostPath).not.toBeNull();
			expect(writtenHostPath !== null && existsSync(writtenHostPath)).toBe(
				true,
			);
			expect(record.ctx_ptr).toBe(true);
			expect(record.ptr).toBe(writtenHostPath ?? "");
			expect(path.basename(record.ptr)).toMatch(/^t5_c9_[0-9a-f]{8}_.+\.log$/);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("fail_fast_policy", () => {
	test("derives strictly decreasing Phi_crit and wallHazardScale and preserves hardCaps", () => {
		const s0 = deriveFailFastPolicy({ strictness: 0.0 });
		const s03 = deriveFailFastPolicy({ strictness: 0.3 });
		const s09 = deriveFailFastPolicy({ strictness: 0.9 });
		const s1 = deriveFailFastPolicy({ strictness: 1.0 });

		expect(s0.phiCrit).toBeGreaterThan(s03.phiCrit);
		expect(s03.phiCrit).toBeGreaterThan(s09.phiCrit);
		expect(s09.phiCrit).toBeGreaterThan(s1.phiCrit);

		expect(s0.wallHazardScale).toBeGreaterThan(s03.wallHazardScale);
		expect(s03.wallHazardScale).toBeGreaterThan(s09.wallHazardScale);
		expect(s09.wallHazardScale).toBeGreaterThan(s1.wallHazardScale);

		for (const pol of [s0, s03, s09, s1]) {
			expect(pol.phiCrit * Math.log(5)).toBeLessThanOrEqual(12.0);
		}

		const withCaps = resolveRuntimeConfig({
			strictness: 0.9,
			hardCaps: {
				defaultBashSec: 30,
				maxBashSec: 60,
				maxCodemodeMs: 90_000,
				sessionDeadlineSec: 1080,
			},
		});
		expect(withCaps.failFast.hardCaps).toEqual({
			defaultBashSec: 30,
			maxBashSec: 60,
			maxCodemodeMs: 90_000,
			sessionDeadlineSec: 1080,
		});
	});
});

describe("declarative user plugin config", () => {
	test("resolves user config path from PI_ADAFASTFAILCPT_CONFIG and PI_CODING_AGENT_DIR", () => {
		expect(
			resolveUserConfigPath({ PI_ADAFASTFAILCPT_CONFIG: "none" }),
		).toBeUndefined();
		expect(
			resolveUserConfigPath({ PI_ADAFASTFAILCPT_CONFIG: "off" }),
		).toBeUndefined();
		expect(
			resolveUserConfigPath({
				PI_CODING_AGENT_DIR: "/tmp/custom-agent-dir",
			}),
		).toBe("/tmp/custom-agent-dir/pi-adafastfailcpt.json");
		expect(
			resolveUserConfigPath({
				PI_CODING_AGENT_DIR: "/tmp/ignored",
				PI_ADAFASTFAILCPT_CONFIG: "/tmp/explicit-cfg.json",
			}),
		).toBe("/tmp/explicit-cfg.json");
		expect(resolveUserConfigPath({})).toBe(
			path.join(os.homedir(), ".pi", "agent", "pi-adafastfailcpt.json"),
		);
	});

	test("parses valid fields, ignores unknown keys, and drops invalid bounds", () => {
		const valid = parseUserPluginConfig({
			pressure: 0.35,
			strictness: 0.9,
			assistMode: "assist",
			streamObserve: true,
			foldTruncatedThinking: true,
			hardCaps: {
				defaultBashSec: 30,
				maxBashSec: 180,
				maxCodemodeMs: 240_000,
			},
			unknownExtraKey: "ignored",
		});
		expect(valid).toEqual({
			pressure: 0.35,
			strictness: 0.9,
			assistMode: "assist",
			streamObserve: true,
			foldTruncatedThinking: true,
			hardCaps: {
				defaultBashSec: 30,
				maxBashSec: 180,
				maxCodemodeMs: 240_000,
			},
		});

		const bad = parseUserPluginConfig({
			pressure: "NaN",
			strictness: 2.5,
			assistMode: "bogus",
			streamObserve: "yes",
			experimentalFoldTruncatedThinking: true,
			hardCaps: {
				maxBashSec: -1,
				maxCodemodeMs: 0,
			},
		});
		expect(bad).toEqual({ strictness: 1 });
	});

	test("loadUserPluginConfig tolerates missing, BOM-prefixed, and malformed files", () => {
		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "pi-adafast-user-cfg-"));
		try {
			expect(loadUserPluginConfig({ PI_CODING_AGENT_DIR: tmpDir })).toEqual({});

			const cfgFile = path.join(tmpDir, "pi-adafastfailcpt.json");
			writeFileSync(
				cfgFile,
				'\uFEFF{"pressure":0.35,"strictness":0.9,"assistMode":"assist"}',
				"utf8",
			);
			expect(loadUserPluginConfig({ PI_CODING_AGENT_DIR: tmpDir })).toEqual({
				pressure: 0.35,
				strictness: 0.9,
				assistMode: "assist",
			});

			writeFileSync(cfgFile, "{not valid json", "utf8");
			expect(loadUserPluginConfig({ PI_CODING_AGENT_DIR: tmpDir })).toEqual({});
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
