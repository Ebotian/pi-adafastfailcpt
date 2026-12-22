import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
	type AssistantContentBlockLike,
	buildStateAnchor,
	type ProjectedEntryLike,
	planTurnBoundary,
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
		messages: [{ role: "assistant", content }],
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
});
