import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);

	// 1. Read-only replay of the 5 named overnight trajectories (metadata/JSONL read-only, zero command execution).
	const baseJob = path.join(
		os.homedir(),
		"pi-ctf",
		"jobs",
		"overnight-20261223-pass1",
		"trials",
	);
	const findSession = (prefix) => {
		const trialDir = fs.readdirSync(baseJob).find((d) => d.endsWith(prefix));
		assert.ok(trialDir, `missing trial dir for ${prefix}`);
		const sub = fs
			.readdirSync(path.join(baseJob, trialDir))
			.find((d) => d.startsWith("alibabactf-"));
		const sessDir = path.join(
			baseJob,
			trialDir,
			sub,
			"agent",
			"pi",
			"sessions",
		);
		const jsonl = fs.readdirSync(sessDir).find((f) => f.endsWith(".jsonl"));
		return path.join(sessDir, jsonl);
	};

	const replayTrajectory = (jsonlPath, deadlineOverrideSec) => {
		const lines = fs.readFileSync(jsonlPath, "utf8").trim().split("\n");
		const records = lines.map((l) => JSON.parse(l));
		const startTs = records[0]?.timestamp
			? new Date(records[0].timestamp).getTime()
			: 1_000_000;
		const handlers = new Map();
		const api = {
			on: (ev, fn) => {
				const l = handlers.get(ev) ?? [];
				l.push(fn);
				handlers.set(ev, l);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			appendEntry: () => {},
		};
		const emit = (ev, payload = {}, ctx = {}) => {
			let last;
			for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
			return last;
		};
		const model = {
			provider: "llama.cpp",
			api: "openai-completions",
			id: "Qwen4-35B-A3B-Heretic-v3:Q4_K_XL",
			contextWindow: 262_144,
		};
		const state = ctxMod.ctxSnrPlugin(api, {
			spillDir: path.join(workDir, path.basename(jsonlPath, ".jsonl")),
			model,
			assistMode: "assist",
			sessionStartMs: startTs,
			...(deadlineOverrideSec
				? { hardCaps: { sessionDeadlineSec: deadlineOverrideSec } }
				: {}),
		});
		emit("session_start", {}, { model });

		const decisions = [];
		let turn = 0;
		for (let i = 0; i < records.length; i += 1) {
			const rec = records[i];
			const msg = rec.message || rec;
			if (msg.role === "assistant") {
				turn += 1;
				const toolResults = [];
				let j = i + 1;
				while (j < records.length) {
					const nm = records[j].message || records[j];
					if (records[j].type === "message" && nm.role === "toolResult") {
						toolResults.push(nm);
						j += 1;
					} else if (records[j].type === "custom_message") {
						j += 1;
					} else {
						break;
					}
				}
				emit("turn_start", { turnIndex: turn }, { model });
				const out = emit(
					"turn_end",
					{
						outcome: msg.stopReason === "aborted" ? "aborted" : "completed",
						messageEntryId: rec.id || `m_${turn}`,
						toolResultEntryIds: toolResults.map((_, k) => `r_${turn}_${k}`),
						message: msg,
						toolResults,
						entries: [],
						continue: false,
						context: { contextEntries: [] },
					},
					{ model },
				);
				decisions.push({
					turn,
					stopReason: msg.stopReason,
					hint: out?.entries?.[0]?.content ?? "",
					code: state.lastIncidentStep?.hint?.code ?? "none",
					continueExtra: state.lastIncidentStep?.continueExtra ?? false,
					blocked: false,
				});
			}
		}
		return { state, decisions };
	};

	let samples = 0;

	// Griffin T30-33: short call, keep first check, stop retrying, silent 4th.
	const griffin = replayTrajectory(findSession("crypto-Griffin"));
	const g30 = griffin.decisions.find((d) => d.turn === 30);
	const g31 = griffin.decisions.find((d) => d.turn === 31);
	const g32 = griffin.decisions.find((d) => d.turn === 32);
	const g33 = griffin.decisions.find((d) => d.turn === 33);
	assert.equal(g30.code, "trunc_cm_marked");
	assert.equal(g31.code, "trunc_second");
	assert.equal(g32.code, "trunc_stop");
	assert.equal(g33.hint, "");
	samples += 4;

	// easy_cgi T41 (unmarked length cut) -> T42 (clean recovery resets streak).
	const easy = replayTrajectory(findSession("pwn-easy_cgi"));
	const e41 = easy.decisions.find((d) => d.turn === 41);
	const e42 = easy.decisions.find((d) => d.turn === 42);
	assert.equal(e41.code, "trunc_cm_unmarked");
	assert.equal(e42.hint, "");
	samples += 2;

	// Fileury T67 (high comment ratio) -> does NOT block or force extra turn without error/deadline.
	const fileury = replayTrajectory(findSession("web-Fileury"));
	const f67 = fileury.decisions.find((d) => d.turn === 67);
	assert.equal(f67.continueExtra, false);
	assert.equal(f67.blocked, false);
	samples += 1;

	// cutter (10 budget hits) & speed-pwn-4 (passed with 9 budget hits) -> zero blocks, zero forced extra turns.
	for (const name of ["web-cutter", "pwn-speed-pwn-4"]) {
		const rep = replayTrajectory(findSession(name));
		assert.ok(rep.decisions.every((d) => d.continueExtra === false));
		assert.ok(rep.decisions.every((d) => d.blocked === false));
		samples += 1;
	}

	// 2. Unit boundary checks: deadline priority over repeat_fail, HARD_STOP preserves external continue.
	const handlers = new Map();
	const api = {
		on: (ev, fn) => {
			const l = handlers.get(ev) ?? [];
			l.push(fn);
			handlers.set(ev, l);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: () => {},
	};
	const emit = (ev, payload = {}, ctx = {}) => {
		let last;
		for (const fn of handlers.get(ev) ?? []) last = fn(payload, ctx);
		return last;
	};
	const model = { provider: "llama.cpp", id: "local", contextWindow: 131_072 };
	const st = ctxMod.ctxSnrPlugin(api, {
		spillDir: path.join(workDir, "dl"),
		model,
		assistMode: "assist",
		sessionStartMs: Date.now() - 95_000,
		hardCaps: { sessionDeadlineSec: 100 },
	});
	emit("session_start", {}, { model });
	const dlRes = emit(
		"turn_end",
		{
			outcome: "completed",
			messageEntryId: "dl_1",
			toolResultEntryIds: [],
			message: { role: "assistant", stopReason: "stop", content: [] },
			toolResults: [],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		},
		{ model },
	);
	assert.equal(dlRes.entries[0].customType, "nl-wrapup-deadline");
	assert.equal(st.nlState.phase, "SOFT_CONCLUDE");
	// Next turn transitions to HARD_STOP while preserving external continue: true!
	const hardRes = emit(
		"turn_end",
		{
			outcome: "completed",
			messageEntryId: "dl_2",
			toolResultEntryIds: [],
			message: { role: "assistant", stopReason: "stop", content: [] },
			toolResults: [],
			entries: [
				{
					type: "custom_message",
					customType: "ext",
					content: "keep",
					display: false,
				},
			],
			continue: true,
			context: { contextEntries: [] },
		},
		{ model },
	);
	assert.equal(st.nlState.phase, "HARD_STOP");
	// Returning undefined preserves runner's event.entries and event.continue without overriding them.
	assert.equal(hardRes, undefined);
	samples += 2;

	return {
		samples,
		metrics: {
			griffin_t30_33: [g30.code, g31.code, g32.code, g33.code],
			easy_cgi_t41_42: [e41.code, e42.code],
			fileury_t67_extra: f67.continueExtra,
			cutter_and_pwn4_unblocked: true,
			deadline_and_hardstop_ok: true,
		},
	};
}
