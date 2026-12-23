// Observation harness for v0.2.0. Run from a fresh build root with Pi 1.11.0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";
import {
	createLocalBashOperations,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

const load = (p) => import(pathToFileURL(path.resolve(p)).href);
const { executeCodemode } = await load(
	"node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/execute.js",
);
const a = await load("dist/index.js");
const log = (name, data) => console.log(name, JSON.stringify(data));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ada-review-"));
const base = {
	callId: "probe",
	turnIndex: 1,
	sessionId: "s",
	spillDir: dir,
	policy: a.deriveCtxPolicy({ contextWindow: 4096 }),
	occupancy: 1,
};
const t = (text) => ({ type: "text", text });
const img = { type: "image", mimeType: "image/png", data: "" }; // Shape only. No image decoding in this diagnostic.
try {
	log("environment", {
		node: process.version,
		platform: process.platform,
		arch: process.arch,
		umask: process.umask().toString(8),
		pi: JSON.parse(
			fs.readFileSync(
				"node_modules/@earendil-works/pi-coding-agent/package.json",
			),
		).version,
	});
	const res = a.admitToolOutput({ ...base, rawText: "x\n".repeat(30000) });
	const mode = (p) => (fs.statSync(p).mode & 0o777).toString(8);
	log("disk", {
		file: mode(res.writtenHostPath),
		session: mode(path.dirname(res.writtenHostPath)),
		bytes: fs.statSync(res.writtenHostPath).size,
		restore: res.ctxPtr.restore.split(" ").slice(0, 3),
	});
	const m = a.admitMixedToolBlocks({
		...base,
		blocks: [t("A".repeat(2048)), t("B".repeat(2048)), img],
	});
	const size = (blocks) =>
		Buffer.byteLength(
			blocks
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("\n"),
		);
	log("join", {
		joined: size(m.blocks),
		budget: m.budgetBytes,
		modified: m.modified,
	});
	const deref = a.admitMixedToolBlocks({
		...base,
		cmdSig: `cat ${res.ctxPtr.ptr}`,
		blocks: Array.from({ length: 32769 }, () => [t("ab"), img]).flat(),
	});
	log("zero-share", {
		rawTextSum: deref.blocks.reduce((n, b) => n + (b.text?.length ?? 0), 0),
		budget: deref.budgetBytes,
	});
	const mixed = a.fitContentAndCodemodeSummary({
		...base,
		content: [t("前".repeat(1400)), img, t("AFTER")],
		details: { calls: [{ id: "1", name: "read", status: "ok" }] },
		windowBudgetBytes: 4096,
	});
	log("order", {
		layout: mixed.content.map((b) => b.type),
		afterBeforeImage: mixed.content[0].text.includes("AFTER"),
		joined: size(mixed.content),
	});
	const tiny = a.fitContentAndCodemodeSummary({
		...base,
		content: [t("x".repeat(300))],
		details: { calls: [{ id: "1", name: "read", status: "ok" }] },
		windowBudgetBytes: 256,
	});
	log("tiny", { budget: 256, actual: tiny ? size(tiny.content) : null });
	const s = SessionManager.inMemory();
	s.appendMessage({ role: "user", content: "Z".repeat(10000), timestamp: 1 });
	const id = s.appendMessage({ role: "user", content: "ok", timestamp: 2 });
	s.appendCompaction("summary", id, 3000);
	log("branch", {
		branchEstimate: a.reconstructBranchTokens(s.getBranch()),
		projected: s
			.buildSessionProjection()
			.messages.map((x) => [x.role, x.summary ?? x.content]),
	});
	const hooks = {},
		pi = {
			on: (k, v) => {
				hooks[k] = v;
			},
			registerFlag() {},
			getFlag() {},
		};
	const state = a.ctxSnrPlugin(pi, { spillDir: dir });
	hooks.session_start({}, {});
	hooks.turn_start({ turnIndex: 1 }, {});
	hooks.tool_result({ toolName: "read", toolCallId: "1", content: [img] }, {});
	const imageTok = state.turnAddedTok;
	const mixedResult = hooks.tool_result(
		{
			toolName: "read",
			toolCallId: "2",
			content: [t("a".repeat(100000)), img],
			structuredContent: { output: "a".repeat(100000) },
		},
		{},
	);
	log("hooks", {
		imageTok,
		imageEstimate: a.estimateMessageTokens(
			{ role: "toolResult", content: [img] },
			0.42,
		),
		visible: size(mixedResult.content),
		structured: mixedResult.structuredContent.output.length,
		events: Object.keys(hooks),
	});
	const text = `ERROR ${"a".repeat(233)}😀`;
	log("unicode", {
		hoistedWellFormed: a.foldLowEntropyText(text, 4096).isWellFormed(),
	});
	const cmd =
		"printf 'https://example.org/test' || curl https://example.org/test";
	let stdout = "";
	await createLocalBashOperations().exec(cmd, process.cwd(), {
		onData: (b) => {
			stdout += b.toString();
		},
	});
	const entries = [
		{
			role: "assistant",
			content: [
				{
					type: "toolCall",
					name: "bash",
					id: "k",
					arguments: { command: cmd },
				},
			],
		},
		{
			role: "toolResult",
			toolCallId: "k",
			toolName: "bash",
			isError: false,
			content: [t(stdout)],
		},
	].map((message, i) => ({
		sourceEntry: { id: String(i), message },
		messages: [message],
	}));
	log(
		"anchor",
		a.buildStateAnchor({ entries, epoch: 1, compactedPtrs: [], rhoHat: 0.42 }),
	);
	const code = '// @options: {"timeout_ms":50}\nfor(let i=0;i<1e8;i++){}';
	const cm = await executeCodemode("cm", { code });
	const body = cm.content.map((b) => b.text).join("\n");
	log("quickjs", {
		calls: cm.details.calls.length,
		cause: body.split("Script error:\n")[1]?.split("\n")[0],
		classified: a.detectCodemodeTimeoutText(body),
		summary: a
			.guardCodemodeCall()
			.summarizeTimeout(cm.details, body, cm.isError),
	});
	const parse = (c) => {
		try {
			return parseCodemodeSource(c).options;
		} catch {
			return "rejected";
		}
	};
	for (const header of [
		'// @options: {"timeout_ms":0}',
		'// @options: {"timeout_ms":1.9}',
		"//@options: not options",
		'// @options: {"timeout_ms":10000}',
	]) {
		const c = `${header}\ntext(1)`;
		log("parser", {
			header,
			original: parse(c),
			after: parse(a.patchCodemodeOptions(c, 200)),
		});
	}
	const q = new Map();
	for (let i = 0; i < 1000; i++)
		a.updateFamilyQuantile(q, "fast_io", i % 100 === 99 ? 600 : 60, 60);
	log("tail", {
		nearestRankP95: 60,
		estimate: q.get("fast_io"),
		classGpp: a.classifyCommandFamily("g++ main.cc"),
		classCompound: a.classifyCommandFamily("echo start && make"),
	});
	let st = a.createHazardStreamState(0);
	for (let i = 0; i <= 64; i++) st = a.recordChunkInterval(st, i * 100);
	a.computePhiSuspicion(st, 7400, a.deriveFailFastPolicy({}), 7400);
	const next = a.recordChunkInterval(st, 6500);
	log("ring", {
		sum: next.sum,
		actual: next.intervalsMs.reduce((s, v) => s + v, 0),
	});
	let stream = a.createHazardStreamState(0);
	for (let i = 0; i <= 1100; i++)
		stream = a.recordChunkInterval(stream, 1000 * i);
	const decision = a.evaluateSurvivalState({
		command: "make",
		stream,
		nowMs: 1100000,
	});
	log("active", {
		phase: decision.phase,
		silence: decision.tSilentMs,
		reason: decision.reason,
	});
	const wrap = a.wrapBashOperations(createLocalBashOperations(), {
		spillDir: dir,
		hardCaps: { maxBashSec: 0.2 },
	});
	for (const command of ["exit 124", "printf ok; sleep 1"]) {
		let output = "";
		const result = await wrap.exec(command, process.cwd(), {
			onData: (b) => {
				output += b.toString();
			},
		});
		log("bash", {
			command,
			exit: result.exitCode,
			receipt: output.includes('"timed_out":true'),
		});
	}
	for (const n of [131072, 1048576]) {
		const rawText = `${Array.from({ length: n / 32 }, (_, i) =>
			String(i).padStart(31, "0"),
		).join("\n")}\n`;
		const times = [];
		for (let i = 0; i < 22; i++) {
			const start = performance.now();
			const out = a.admitToolOutput({ ...base, rawText });
			if (i >= 2) times.push(performance.now() - start);
			fs.unlinkSync(out.writtenHostPath);
		}
		times.sort((a, b) => a - b);
		log("diskTime", {
			bytes: n,
			samples: 20,
			medianMs: times[9],
			p95Ms: times[18],
			peakKiB: process.resourceUsage().maxRSS,
		});
	}
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}
