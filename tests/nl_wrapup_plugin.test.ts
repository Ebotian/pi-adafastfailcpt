import { describe, expect, test } from "bun:test";
import {
	evaluateNlWrapup,
	NL_BUDGET_CUE,
	NL_DEADLINE_CUE,
	NL_LENGTH_CUE,
	type NlWrapupState,
} from "../src/engines/epoch.ts";

describe("generalized NL wrap-up recovery", () => {
	test("intercepts stopReason=length and empty {} required-arg tool calls with max_recoveries=1", () => {
		const init: NlWrapupState = { phase: "ACTIVE", incidentRecoveries: 0 };

		const d1 = evaluateNlWrapup({
			state: init,
			message: {
				role: "assistant",
				stopReason: "length",
				content: [{ type: "text", text: "truncated..." }],
			},
			nowMs: 1_000_000,
		});
		expect(d1.triggered).toBe("budget");
		expect(d1.continue).toBe(true);
		expect(d1.entries[0]?.content).toBe(NL_LENGTH_CUE);
		expect(d1.entries[0]?.content).not.toBe(NL_BUDGET_CUE);
		expect(d1.state.incidentRecoveries).toBe(1);

		const d2 = evaluateNlWrapup({
			state: d1.state,
			message: {
				role: "assistant",
				stopReason: "length",
				content: [{ type: "text", text: "truncated again..." }],
			},
			nowMs: 1_010_000,
		});
		expect(d2.triggered).toBe("none");
		expect(d2.continue).toBe(false);
		expect(d2.entries).toEqual([]);

		const clean = evaluateNlWrapup({
			state: d2.state,
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
			},
			nowMs: 1_020_000,
		});
		expect(clean.triggered).toBe("none");
		expect(clean.state.incidentRecoveries).toBe(0);

		const emptyCall = evaluateNlWrapup({
			state: clean.state,
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [{ type: "toolCall", name: "bash", arguments: {} }],
			},
			nowMs: 1_030_000,
		});
		expect(emptyCall.triggered).toBe("budget");
		expect(emptyCall.continue).toBe(true);
		expect(emptyCall.entries[0]?.content).toBe(NL_BUDGET_CUE);

		const validCall = evaluateNlWrapup({
			state: clean.state,
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [
					{ type: "toolCall", name: "bash", arguments: { command: "id" } },
					{ type: "toolCall", name: "custom_no_args", arguments: {} },
				],
			},
			nowMs: 1_040_000,
		});
		expect(validCall.triggered).toBe("none");
		expect(validCall.continue).toBe(false);
	});

	test("emits deadline wrap-up cue ONLY when hardCaps.sessionDeadlineSec is explicitly set", () => {
		const startMs = 1_000_000;
		const normalMsg = {
			role: "assistant",
			stopReason: "toolUse",
			content: [
				{ type: "toolCall", name: "bash", arguments: { command: "ls" } },
			],
		};

		const noDeadline = evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: 0 },
			message: normalMsg,
			nowMs: startMs + 10 * 3600 * 1000,
			sessionStartMs: startMs,
		});
		expect(noDeadline.triggered).toBe("none");
		expect(noDeadline.state.phase).toBe("ACTIVE");
		expect(noDeadline.entries).toEqual([]);

		const before = evaluateNlWrapup({
			state: { phase: "ACTIVE", incidentRecoveries: 0 },
			message: normalMsg,
			nowMs: startMs + 989_000,
			sessionStartMs: startMs,
			sessionDeadlineSec: 1080,
		});
		expect(before.triggered).toBe("none");

		const atWrap = evaluateNlWrapup({
			state: before.state,
			message: normalMsg,
			nowMs: startMs + 990_000,
			sessionStartMs: startMs,
			sessionDeadlineSec: 1080,
		});
		expect(atWrap.triggered).toBe("deadline");
		expect(atWrap.continue).toBe(true);
		expect(atWrap.state.phase).toBe("SOFT_CONCLUDE");
		expect(atWrap.entries[0]?.content).toBe(NL_DEADLINE_CUE);

		const after = evaluateNlWrapup({
			state: atWrap.state,
			message: normalMsg,
			nowMs: startMs + 1_005_000,
			sessionStartMs: startMs,
			sessionDeadlineSec: 1080,
		});
		expect(after.triggered).toBe("none");
		expect(after.continue).toBe(false);
		expect(after.state.phase).toBe("HARD_STOP");
	});

	test("emits NL_LENGTH_CUE on length-truncated empty write/codemode tool calls", () => {
		for (const name of ["write", "codemode"]) {
			const res = evaluateNlWrapup({
				state: { phase: "ACTIVE", incidentRecoveries: 0 },
				message: {
					role: "assistant",
					stopReason: "length",
					content: [{ type: "toolCall", name, arguments: {} }],
				},
				nowMs: 2_000_000,
			});
			expect(res.triggered).toBe("budget");
			expect(res.continue).toBe(true);
			expect(res.entries[0]?.content).toBe(NL_LENGTH_CUE);
			expect(res.entries[0]?.content).toContain("incremental_edit");
		}
	});
});
