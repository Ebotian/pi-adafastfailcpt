import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type AssistantContentBlockLike,
	buildStateAnchor,
	extractConfirmedWrites,
	isBoilerplateOrMalformedUrl,
	type ProjectedEntryLike,
	planTurnBoundary,
	pruneAnchorToCharLimit,
	rankEvictionCandidates,
	STATE_ANCHOR_MAX_TOK,
	scoreRetentionUtility,
} from "../src/engines/epoch.ts";
import { initTelemetryState } from "../src/estimators/telemetry.ts";

function makeUser(id: string, text: string): ProjectedEntryLike {
	return {
		sourceEntry: { id, type: "message" },
		messages: [{ role: "user", content: [{ type: "text", text }] }],
	};
}

function makeAssistant(
	id: string,
	turn: number,
	opts: {
		thinking?: string;
		text?: string;
		toolCallId?: string;
		toolName?: string;
		args?: Record<string, unknown>;
		provider?: string;
	},
): ProjectedEntryLike {
	const content: AssistantContentBlockLike[] = [];
	if (opts.thinking)
		content.push({ type: "thinking", thinking: opts.thinking });
	if (opts.text) content.push({ type: "text", text: opts.text });
	if (opts.toolName) {
		content.push({
			type: "toolCall",
			id: opts.toolCallId ?? `tc_${turn}`,
			name: opts.toolName,
			arguments: opts.args ?? { command: `cmd_${turn}` },
		});
	}
	return {
		sourceEntry: { id, type: "message" },
		messages: [
			{
				role: "assistant",
				...(opts.provider ? { provider: opts.provider } : {}),
				content,
			},
		],
	};
}

function makeToolResult(
	id: string,
	callId: string,
	text: string,
	isError = false,
): ProjectedEntryLike {
	return {
		sourceEntry: { id, type: "message" },
		messages: [
			{
				role: "toolResult",
				toolCallId: callId,
				toolName: "bash",
				isError,
				content: [{ type: "text", text }],
			},
		],
	};
}

describe("hysteresis Epoch compaction and ACT-R utility eviction", () => {
	test("ranks candidates by Priority=tok^beta/U_ret, preserves user+toolCall spine, gates thinking by compat, emits <=400 tok StateAnchor", () => {
		const uNoise = scoreRetentionUtility({
			age: 10,
			refCountRecent: 0,
			isError: false,
			effectiveEntropy: 0.1,
		});
		const uErr = scoreRetentionUtility({
			age: 10,
			refCountRecent: 0,
			isError: true,
			effectiveEntropy: 0.1,
		});
		const uRef = scoreRetentionUtility({
			age: 10,
			refCountRecent: 2,
			isError: false,
			effectiveEntropy: 0.1,
		});
		expect(uNoise).toBeGreaterThan(0);
		expect(uErr).toBeGreaterThan(uNoise);
		expect(uRef).toBeGreaterThan(uNoise);

		const ranked = rankEvictionCandidates([
			{
				entryId: "err",
				turn: 1,
				age: 10,
				tokens: 10_000,
				reclaimTok: 9_850,
				rawText: "err",
				callId: "c1",
				cmdSig: "cmd1",
				isError: true,
				existingPtr: null,
				gzRatio: 0.1,
				uniqLineRatio: 0.1,
				effectiveEntropy: 0.1,
				refCountRecent: 0,
			},
			{
				entryId: "noise",
				turn: 1,
				age: 10,
				tokens: 10_000,
				reclaimTok: 9_850,
				rawText: "noise",
				callId: "c2",
				cmdSig: "cmd2",
				isError: false,
				existingPtr: null,
				gzRatio: 0.1,
				uniqLineRatio: 0.1,
				effectiveEntropy: 0.1,
				refCountRecent: 0,
			},
		]);
		expect(ranked[0]?.entryId).toBe("noise");

		const tmpDir = mkdtempSync(path.join(os.tmpdir(), "ada-epo-"));
		try {
			const entries: ProjectedEntryLike[] = [makeUser("u1", "analyze build")];
			const huge = "REPEAT_NOISE_LINE_XYZ\n".repeat(1200);
			const longThink = "reasoning chain over module symbols ".repeat(180);
			for (let t = 1; t <= 4; t += 1) {
				entries.push(
					makeAssistant(`a${t}`, t, {
						thinking: longThink,
						text: `step ${t}`,
						toolCallId: `tc_${t}`,
						toolName: t === 1 ? "write" : "bash",
						provider: "llama.cpp",
						args:
							t === 1
								? { path: "/srv/project/index.ts", content: "export {};" }
								: { command: `dump_${t}` },
					}),
				);
				entries.push(
					makeToolResult(`tr${t}`, `tc_${t}`, `${huge}0x${t}0000\n`),
				);
			}
			entries.push(
				makeAssistant("a5", 5, {
					thinking: longThink,
					text: "error step",
					toolCallId: "tc_5",
					toolName: "bash",
					provider: "llama.cpp",
					args: { command: "python3 bad.py" },
				}),
			);
			entries.push(
				makeToolResult(
					"tr5",
					"tc_5",
					`TRACEBACK ERROR 0x555555\n${"a".repeat(3000)}`,
					true,
				),
			);
			for (let t = 6; t <= 9; t += 1) {
				entries.push(
					makeAssistant(`a${t}`, t, {
						thinking: longThink,
						text: `checking 0x10000 at turn ${t}`,
						toolCallId: `tc_${t}`,
						toolName: "bash",
						provider: "llama.cpp",
						args: { command: `check_${t} 0x10000` },
					}),
				);
				entries.push(makeToolResult(`tr${t}`, `tc_${t}`, "ok short"));
			}

			const dsPlan = planTurnBoundary({
				entries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				currentTok: 900_000,
				model: {
					provider: "deepseek",
					id: "deepseek-v4-flash-vision-exp",
					contextWindow: 1_000_000,
					cost: { input: 1, cacheRead: 0.02 },
					compat: { requiresReasoningContentOnAssistantMessages: true },
				},
				pressure: 0.5,
				willContinue: true,
				spillDir: tmpDir,
			});
			expect(dsPlan.band.allowPruneThinking).toBe(false);
			expect(dsPlan.compactionPlan.strippedThinkIds).toEqual([]);

			// D03: unknown-provenance thinking is preserved by default even on local models.
			const unknownProvEntries = [
				...entries,
				makeAssistant("a_unk", 0, {
					thinking: longThink,
					text: "unknown provenance",
				}),
			];
			const unkPlan = planTurnBoundary({
				entries: unknownProvEntries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				currentTok: 96_000,
				model: {
					provider: "llama.cpp",
					id: "local-131k",
					contextWindow: 131_072,
					cost: { input: 0, cacheRead: 0 },
				},
				pressure: 0.5,
				telemetryState: initTelemetryState({ initialRho: 0.472 }),
				willContinue: true,
				spillDir: tmpDir,
			});
			expect(unkPlan.compactionPlan.strippedThinkIds).not.toContain("a_unk");

			const localPlan = planTurnBoundary({
				entries,
				message: { role: "assistant", stopReason: "toolUse", content: [] },
				epoch: 0,
				currentTok: 96_000,
				model: {
					provider: "llama.cpp",
					id: "local-131k",
					contextWindow: 131_072,
					cost: { input: 0, cacheRead: 0 },
				},
				pressure: 0.5,
				telemetryState: initTelemetryState({ initialRho: 0.472 }),
				willContinue: true,
				spillDir: tmpDir,
			});
			expect(localPlan.compactionPlan.triggered).toBe(true);
			expect(localPlan.compactionPlan.strippedThinkIds.length).toBeGreaterThan(
				0,
			);
			expect(localPlan.compactionPlan.evictedToolIds.length).toBeGreaterThan(0);
			expect(localPlan.compactionPlan.evictedToolIds).not.toContain("tr5");

			for (const edit of localPlan.compactionPlan.edits) {
				expect(edit.targetId.startsWith("u")).toBe(false);
				if (edit.targetId.startsWith("a")) {
					const blocks = edit.replacement?.content ?? [];
					expect(blocks.some((b) => b.type === "thinking")).toBe(false);
					expect(blocks.some((b) => b.type === "toolCall")).toBe(true);
				}
			}

			const anchor = localPlan.compactionPlan.stateAnchor;
			expect(anchor).not.toBeNull();
			const anchorTok = Math.ceil(
				JSON.stringify(anchor).length *
					Math.max(0.535, localPlan.telemetryState.rhoHat),
			);
			expect(anchorTok).toBeLessThanOrEqual(STATE_ANCHOR_MAX_TOK);

			const builtAnchor = buildStateAnchor({
				epoch: 2,
				entries,
				compactedPtrs: localPlan.compactionPlan.compactedPtrs,
				rhoHat: 0.535,
			});
			expect(
				Math.ceil(JSON.stringify(builtAnchor).length * 0.535),
			).toBeLessThanOrEqual(STATE_ANCHOR_MAX_TOK);

			const noComp = planTurnBoundary({
				entries: [
					makeUser("u1", "hi"),
					makeAssistant("a1", 1, { text: "ok", toolName: "bash" }),
					makeToolResult("t1", "tc_1", "tiny"),
				],
				message: { role: "assistant", stopReason: "stop", content: [] },
				epoch: 0,
				currentTok: 120_000,
				model: { contextWindow: 131_072, cost: { input: 0, cacheRead: 0 } },
				willContinue: true,
				skipDiskWrite: true,
			});
			expect(noComp.compactionPlan.triggered).toBe(false);
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	test("Definition-A nestedCalls extraction, delete-then-add recency, boilerplate URL filter, and trim-to-0 drop order", () => {
		const entries: ProjectedEntryLike[] = [
			{
				sourceEntry: { id: "a_cm", type: "message" },
				messages: [
					{
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "cm_1",
								name: "codemode",
								arguments: { code: "await tools.write({});" },
							},
						],
					},
				],
			},
			{
				sourceEntry: { id: "tr_cm", type: "message" },
				messages: [
					{
						role: "toolResult",
						toolCallId: "cm_1",
						toolName: "codemode",
						isError: false,
						content: [
							{
								type: "text",
								text: "ok https://pip.pypa.io/en/stable/ https://index.crates.io/ab",
							},
						],
						nestedCalls: {
							complete: true,
							calls: [
								{
									id: "cm_1/1",
									name: "write",
									status: "ok",
									arguments: { path: "/work/a.py", content: "v1" },
								},
								{
									id: "cm_1/2",
									name: "write",
									status: "ok",
									arguments: { path: "/work/b.py", content: "v1" },
								},
								{
									id: "cm_1/3",
									name: "write",
									status: "ok",
									arguments: { content: "truncated-missing-path" },
								},
								{
									id: "cm_1/4",
									name: "edit",
									status: "error",
									arguments: { path: "/work/bad.py" },
								},
								{
									id: "cm_1/5",
									name: "bash",
									status: "unfinished",
									arguments: { command: "sleep_hang" },
								},
								{
									id: "cm_1/6",
									name: "bash",
									status: "error",
									arguments: { command: "python3   /work/fail.py" },
								},
								{
									id: "cm_1/7",
									name: "edit",
									status: "ok",
									arguments: { path: "/work/a.py" },
								},
							],
						},
					},
				],
			},
		];

		const confirmed = extractConfirmedWrites(entries);
		expect(confirmed.filesWritten).toEqual(["/work/b.py", "/work/a.py"]);
		expect(confirmed.failedCmds).toEqual([
			"edit /work/bad.py",
			"python3 /work/fail.py",
		]);
		expect(isBoilerplateOrMalformedUrl("https://pip.pypa.io/warnings")).toBe(
			true,
		);
		expect(isBoilerplateOrMalformedUrl("https://index.crates.io/")).toBe(true);
		expect(isBoilerplateOrMalformedUrl("https://json-schema.org/draft")).toBe(
			true,
		);
		expect(isBoilerplateOrMalformedUrl("https://foo.sourceforge.net/bar")).toBe(
			true,
		);
		expect(
			isBoilerplateOrMalformedUrl(
				"https://github.com/rust-lang/crates.io-index",
			),
		).toBe(true);
		expect(isBoilerplateOrMalformedUrl('https://example.org/"bad')).toBe(true);
		expect(isBoilerplateOrMalformedUrl("https://example.org/valid")).toBe(
			false,
		);

		const anchor = buildStateAnchor({
			epoch: 1,
			entries,
			compactedPtrs: [],
			rhoHat: 0.5,
		});
		expect(anchor.files_written).toEqual(["/work/b.py", "/work/a.py"]);
		expect(anchor.failed_cmds).toEqual([
			"edit /work/bad.py",
			"python3 /work/fail.py",
		]);
		expect(anchor.verified_addrs_urls).toEqual([]);
		expect(anchor.mentioned_addrs_urls ?? []).not.toContain(
			"https://pip.pypa.io/en/stable/",
		);

		// Drop order: mentioned -> excess compacted_ptrs -> excess failed_cmds -> excess verified -> compacted_ptrs -> failed_cmds -> verified_addrs_urls -> files_written down to 0.
		const bigAnchor = pruneAnchorToCharLimit(
			{
				epoch: 2,
				files_written: [`/${"p".repeat(120)}.py`, `/${"q".repeat(120)}.py`],
				verified_addrs_urls: ["https://example.org/v1"],
				mentioned_addrs_urls: ["https://example.org/m1"],
				failed_cmds: ["cmd_err_1"],
				compacted_ptrs: ["/var/spool/cm-out/t1_a.log"],
			},
			280,
		);
		expect(JSON.stringify(bigAnchor).length).toBeLessThanOrEqual(280);
		expect(bigAnchor.mentioned_addrs_urls).toBeUndefined();
		expect(bigAnchor.verified_addrs_urls).toEqual([]);
		expect(bigAnchor.failed_cmds).toEqual([]);
		expect(bigAnchor.compacted_ptrs).toEqual([]);
		expect(bigAnchor.files_written).toEqual([`/${"q".repeat(120)}.py`]);

		// Balanced survival at realistic 747-char budget: 8 verbose ptrs must NOT wipe out verified URLs or failed commands.
		const balancedAnchor = pruneAnchorToCharLimit(
			{
				epoch: 3,
				files_written: ["/work/solve.py", "/work/flag.txt"],
				verified_addrs_urls: [
					"https://app.example.test/api/v1",
					"0x401234",
					"0x602080",
					"0x7fff1000",
				],
				mentioned_addrs_urls: ["https://noise.example.test/extra"],
				failed_cmds: [
					"python3 attempt1.py",
					"curl https://app.example.test/500",
				],
				compacted_ptrs: Array.from(
					{ length: 8 },
					(_, i) => `/var/spool/cm-out/sess_long_${i}_${"a".repeat(52)}.log`,
				),
			},
			747,
		);
		expect(JSON.stringify(balancedAnchor).length).toBeLessThanOrEqual(747);
		expect(balancedAnchor.mentioned_addrs_urls).toBeUndefined();
		expect(balancedAnchor.verified_addrs_urls.length).toBeGreaterThanOrEqual(3);
		expect(balancedAnchor.failed_cmds).toEqual([
			"python3 attempt1.py",
			"curl https://app.example.test/500",
		]);
		expect(balancedAnchor.compacted_ptrs.length).toBeGreaterThanOrEqual(2);
		expect(balancedAnchor.files_written).toEqual([
			"/work/solve.py",
			"/work/flag.txt",
		]);

		const zeroed = pruneAnchorToCharLimit(
			{
				epoch: 3,
				files_written: [`/${"x".repeat(400)}.py`, `/${"y".repeat(400)}.py`],
				verified_addrs_urls: [],
				failed_cmds: [],
				compacted_ptrs: [],
			},
			200,
		);
		expect(JSON.stringify(zeroed).length).toBeLessThanOrEqual(200);
		expect(zeroed.files_written).toEqual([]);
	});
});
