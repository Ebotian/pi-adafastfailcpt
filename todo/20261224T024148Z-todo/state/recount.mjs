// Read-only. Only aggregate metadata leaves this process. Never replay a tool call.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const run = "overnight-20261223-pass1";
const read = (p) => readFileSync(p, "utf8").trim().split(/\r?\n/);
const html = read(
	process.argv[2] ?? join(homedir(), ".cache/agy-tmp", run + "-report.html"),
);
const report = JSON.parse(
	html
		.find((s) => s.startsWith("const DATA = "))
		.slice(13)
		.replace(/;$/, ""),
);
assert.equal(report.runId, run);
const rows = read(
	process.argv[3] ?? join(homedir(), "pi-ctf/jobs", run, "state.jsonl"),
).map(JSON.parse);
const count = {},
	cuts = [],
	focus = [],
	clean = [],
	passed = [],
	cache = [],
	mods = new Set(),
	ptrs = new Set(),
	refs = new Set();
const inc = (k, n = 1) => (count[k] = (count[k] ?? 0) + n);
for (const row of rows) {
	const name = row.task.split("-").pop(),
		pass = row.status === "passed";
	const agent = dirname(row.resultJson) + "/agent/";
	const trajectory = JSON.parse(
		readFileSync(agent + "trajectory.json", "utf8"),
	);
	assert.equal(trajectory.agent.version, "1.10.0");
	const steps = trajectory.steps.filter((s) => s.source === "agent");
	assert.equal(
		new Set(steps.map((s) => s.extra.pi_event_id)).size,
		steps.length,
	);
	const byEntry = new Map(steps.map((s) => [s.extra.pi_event_id, s]));
	const starts = new Set(),
		ends = new Set();
	for (const line of read(agent + "pi.txt")) {
		if (!line.startsWith("{")) continue;
		let x;
		try {
			x = JSON.parse(line);
		} catch {
			inc("partialLines");
			continue;
		}
		if (x.type === "message_update") inc("updates");
		if (x.type === "tool_execution_start") starts.add(x.toolCallId);
		if (x.type === "tool_execution_end") ends.add(x.toolCallId);
		if (x.type === "turn_end") inc("ended");
	}
	let afterDeadline = false;
	const byId = new Map(),
		calls = new Map(),
		blocked = new Set(),
		localPtrs = new Set(),
		missing = new Set();
	let t = 0,
		hitRun = 0,
		longest = 0,
		edits = 0,
		hits = 0,
		out = 0,
		last = null;
	inc(row.status);
	cache.push(row.cachePct);
	for (const line of read(row.sessionJsonlPath)) {
		const e = JSON.parse(line),
			m = e.message ?? {},
			c = m.content ?? [];
		if (e.type === "compaction") inc("native");
		if (e.type === "custom_message") {
			inc(e.customType);
			if (e.customType === "nl-wrapup-deadline") afterDeadline = true;
			if (last) last.tags.push(e.customType);
		}
		if (e.type === "context_edit") {
			edits++;
			inc("edits");
			const old = byId.get(e.targetId);
			inc("edit_" + (old?.role ?? "unknown"));
			if (old?.stopReason === "length") inc("editedCut");
			if (
				old?.content?.some((b) => b.type === "thinking") &&
				!e.replacement?.content?.some((b) => b.type === "thinking")
			)
				inc("removedThink");
		}
		if (e.type !== "message") continue;
		byId.set(e.id, m);
		if (m.role === "assistant") {
			const step = byEntry.get(e.id);
			if (!step) {
				assert.equal(m.stopReason, "aborted");
				inc("missingAbort");
			} else {
				byEntry.delete(e.id);
				assert.equal(step.extra.stop_reason, m.stopReason);
				assert.equal(
					step.metrics?.completion_tokens ?? 0,
					m.usage?.output ?? 0,
				);
				inc("matched");
			}
			t++;
			inc(m.stopReason);
			if (afterDeadline) {
				inc("afterDeadline_" + m.stopReason);
				afterDeadline = false;
			}
			const u = m.usage ?? {},
				o = u.output ?? 0;
			out += o;
			const mark = c.reduce(
				(n, b) =>
					n +
					((b.type === "thinking"
						? b.thinking
						: b.type === "text"
							? b.text
							: ""
					)?.match(/reasoning_budget=0/g)?.length ?? 0),
				0,
			);
			hits += mark;
			hitRun = mark ? hitRun + 1 : 0;
			longest = Math.max(longest, hitRun);
			if (mark) {
				if (hitRun >= 3) inc("thirdPlus");
				if (m.stopReason === "aborted") inc("markedAbort");
				inc("marked");
				inc(pass ? "markedPass" : "markedFail");
				inc("markedTok", o);
			}
			if (!["length", "aborted", "error"].includes(m.stopReason)) clean.push(o);
			if (pass) passed.push(o);
			const tc = c.filter((b) => b.type === "toolCall");
			last = {
				name,
				t,
				o,
				mark,
				third: hitRun >= 3,
				ms: m.durationMs,
				tags: [],
			};
			if (m.stopReason === "length") {
				cuts.push(last);
				assert.equal(tc.length, 1);
			}
			if (
				{
					Griffin: [29, 30, 31, 32, 33, 34, 35],
					easy_cgi: [41, 42],
					Fileury: [67],
				}[name]?.includes(t)
			)
				focus.push(last);
			for (const b of tc) {
				inc("calls");
				calls.set(b.id, { last, cut: m.stopReason === "length" });
				const a = b.arguments ?? {},
					arg = JSON.stringify(a);
				for (const p of localPtrs) if (arg.includes(p)) refs.add(p);
				if (m.stopReason === "length") {
					assert.equal(b.name, "codemode");
					assert.deepEqual(a, {});
					if (starts.has(b.id) && ends.has(b.id)) inc("cutStartEnd");
					if (
						c.some(
							(z) =>
								z.type === "thinking" &&
								z.thinkingSignature === "reasoning_content",
						)
					)
						inc("cutFieldTag");
				}
				if (b.name === "codemode" && typeof a.code === "string") {
					const size = a.code.length;
					const comments = a.code
						.split("\n")
						.filter((l) => /^\s*(#|\/\/)/.test(l))
						.reduce((s, l) => s + l.length, 0);
					if (comments >= 1000 && comments >= 0.4 * size) {
						inc("longComment");
						if (mark) inc("longCommentMarked");
					}
					if (comments >= 1500 && comments >= 0.5 * size) {
						inc("strongComment");
						if (pass) inc("strongCommentPass");
					}
					if (size) last.commentPct = Math.round((100 * comments) / size);
				}
			}
		} else if (m.role === "toolResult") {
			inc("results");
			if (m.isError) inc("errors");
			const txt = c
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			const call = calls.get(m.toolCallId);
			if (
				call?.cut &&
				m.isError &&
				txt.startsWith(
					'Tool call "codemode" was not executed: the response hit the output token limit',
				)
			)
				inc("cutRejected");
			if (call?.last.mark && !m.isError && !call.last.observed) {
				inc("markedNonErrorTurns");
				if (call.last.third) inc("thirdPlusNonError");
				call.last.observed = true;
			}
			if (call?.last.mark && m.isError) inc("markedErrorResults");
			const header = txt.split("\n", 1)[0];
			if (header.startsWith("{")) {
				let h;
				try {
					h = JSON.parse(header);
				} catch {}
				if (h?.blocked === true && m.isError && /^[WE]\d{3}$/.test(h.code)) {
					inc("blocked_" + h.code);
					if (/^W20[34]$/.test(h.code)) {
						blocked.add(t);
						inc("warningBytes", Buffer.byteLength(txt));
						if (call?.last && !call.last.warning) {
							call.last.warning = true;
							inc("warningTurnTok", call.last.o);
						}
					}
				}
				if (h?.ctx_ptr === true && typeof h.ptr === "string") {
					localPtrs.add(h.ptr);
					ptrs.add(h.ptr);
				}
			}
			inc("ptrText", (txt.match(/ctx[_-]ptr/g) ?? []).length);
			for (const match of txt.matchAll(/No module named ['"]([\w.-]+)['"]/g)) {
				const mod = match[1].split(".")[0];
				mods.add(mod);
				missing.add(mod);
				inc("missingMentions");
			}
		}
	}
	assert.equal(byEntry.size, 0);
	assert.deepEqual([t, hits, out], [row.turns, row.budgetHits, row.outTokens]);
	inc("turns", t);
	inc("tokens", out);
	inc("Wturns", blocked.size);
	if (edits) inc("editedSessions");
	if (missing.size) inc("missingSessions");
	if (longest >= 3) {
		inc("streakSessions");
		if (pass) inc("streakPass");
	}
	count.maxStreak = Math.max(count.maxStreak ?? 0, longest);
}
clean.sort((a, b) => a - b);
cache.sort((a, b) => a - b);
const summary = {
	run,
	sessions: rows.length,
	reportAnchors: report.telemetry.totalAnchors,
	native: 0,
	updates: 0,
	cutFieldTag: 0,
	strongCommentPass: 0,
	...count,
	missingNames: mods.size,
	pointers: ptrs.size,
	referencedLater: refs.size,
	clean: clean.length,
	nearestRank: [0.5, 0.95, 0.99, 0.995, 1].map(
		(p) => clean[Math.ceil(p * clean.length) - 1],
	),
	cleanOver8192: clean.filter((o) => o > 8192).length,
	passMax: Math.max(...passed),
	cacheMedian: (cache[20] + cache[21]) / 2,
};
console.log(JSON.stringify(summary, null, 2));
for (const f of focus) console.log(JSON.stringify(f));
assert.equal(cuts.length, report.telemetry.totalLengthStops);
assert.equal(summary.ptrText, report.telemetry.totalCtxPtrs);
// Pin this corpus only. Missing data, schema drift, or changed counts fail explicitly.
for (const [k, v] of Object.entries({
	sessions: 42,
	matched: 2508,
	missingAbort: 8,
	turns: 2516,
	tokens: 2638646,
	marked: 180,
	length: 5,
	cutRejected: 5,
	cutFieldTag: 5,
	cutStartEnd: 5,
	"nl-wrapup-budget": 2,
	blocked_W203: 60,
	blocked_W204: 19,
	Wturns: 78,
	native: 0,
	"state-anchor": 25,
	edits: 509,
	edit_toolResult: 509,
	editedSessions: 18,
	pointers: 50,
	referencedLater: 1,
	"nl-wrapup-deadline": 31,
	afterDeadline_aborted: 8,
	afterDeadline_toolUse: 23,
	clean: 2480,
	cleanOver8192: 2,
	markedNonErrorTurns: 165,
	thirdPlus: 43,
	thirdPlusNonError: 37,
	missingSessions: 16,
	missingNames: 23,
	longComment: 22,
	longCommentMarked: 20,
	strongComment: 16,
	strongCommentPass: 0,
	updates: 0,
	passMax: 4856,
}))
	assert.equal(summary[k], v, k);
assert.deepEqual(summary.nearestRank, [475, 4343, 5026, 5286, 11837]);
assert.equal(new Set(rows.map((r) => r.sessionJsonlPath)).size, 42);
assert.deepEqual(
	cuts.map((f) => f.t).sort((a, b) => a - b),
	[30, 31, 32, 33, 41],
);
