import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const LLAMA_URL =
	process.env.LLAMA_SERVER_URL ?? "http://127.0.0.1:8080/v1/chat/completions";
const LLAMA_MODEL =
	process.env.LLAMA_MODEL ?? "Qwen4-35B-A3B-Heretic-v3:Q4_K_XL";

function quantile(sorted, q) {
	if (sorted.length === 0) return 0;
	const idx = Math.min(
		sorted.length - 1,
		Math.max(0, Math.ceil(sorted.length * q) - 1),
	);
	return sorted[idx];
}

function median(values) {
	if (values.length === 0) return 0;
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function makePluginHost(sm) {
	const handlers = new Map();
	const appended = [];
	const api = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: (t, d) => {
			appended.push({
				t,
				d,
				bytes: Buffer.byteLength(JSON.stringify(d ?? null)),
			});
			return sm ? sm.appendCustomEntry(t, d) : appended.length;
		},
	};
	const emit = (ev, payload = {}, ctx = {}) => {
		let last;
		for (const fn of handlers.get(ev) ?? []) {
			last = fn(payload, ctx);
		}
		return last;
	};
	return { api, emit, appended, handlers };
}

function createLlamaStreamFn({ AssistantMessageEventStream, modelDef }) {
	const requests = [];
	const streamFn = async (_model, llmContext, options) => {
		const stream = new AssistantMessageEventStream();
		const startedAt = Date.now();
		try {
			const toolMap = new Map();
			const oaiMessages = [];
			for (const msg of llmContext.messages ?? []) {
				if (msg.role === "system") {
					const sysText =
						typeof msg.content === "string"
							? msg.content
							: (msg.content ?? [])
									.map((b) => (b.type === "text" ? b.text : ""))
									.join("\n");
					oaiMessages.push({ role: "system", content: sysText });
					for (const t of msg.toolsAdded ?? []) {
						toolMap.set(t.name, {
							type: "function",
							function: {
								name: t.name,
								description: t.description ?? t.name,
								parameters: t.parameters ?? { type: "object", properties: {} },
							},
						});
					}
					for (const tr of msg.toolsRemoved ?? []) {
						toolMap.delete(typeof tr === "string" ? tr : tr.name);
					}
				} else if (msg.role === "user") {
					const text =
						typeof msg.content === "string"
							? msg.content
							: (msg.content ?? [])
									.map((b) => (b.type === "text" ? b.text : ""))
									.join("\n");
					oaiMessages.push({ role: "user", content: text });
				} else if (msg.role === "assistant") {
					const text = (msg.content ?? [])
						.filter((b) => b.type === "text")
						.map((b) => b.text)
						.join("\n");
					const toolCalls = (msg.content ?? [])
						.filter((b) => b.type === "toolCall")
						.map((tc) => ({
							id: tc.id,
							type: "function",
							function: {
								name: tc.name,
								arguments: JSON.stringify(tc.arguments ?? {}),
							},
						}));
					const entry = { role: "assistant", content: text };
					if (toolCalls.length > 0) entry.tool_calls = toolCalls;
					oaiMessages.push(entry);
				} else if (msg.role === "toolResult") {
					const text = (msg.content ?? [])
						.map((b) => (b.type === "text" ? b.text : ""))
						.join("\n");
					oaiMessages.push({
						role: "tool",
						tool_call_id: msg.toolCallId,
						content: text,
					});
				}
			}
			const tools = Array.from(toolMap.values());
			const body = {
				model: LLAMA_MODEL,
				temperature: 0.0,
				seed: 42,
				max_tokens: 1024,
				messages: oaiMessages,
				...(tools.length > 0 ? { tools } : {}),
			};
			const resp = await fetch(LLAMA_URL, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
				signal: options?.signal,
			});
			if (!resp.ok) {
				const errText = await resp.text();
				throw new Error(`llama-server HTTP ${resp.status}: ${errText}`);
			}
			const data = await resp.json();
			const choice = data.choices?.[0];
			const msg = choice?.message ?? {};
			const content = [];
			if (typeof msg.reasoning_content === "string" && msg.reasoning_content) {
				content.push({ type: "thinking", thinking: msg.reasoning_content });
			}
			if (typeof msg.content === "string" && msg.content.length > 0) {
				content.push({ type: "text", text: msg.content });
			}
			for (const tc of msg.tool_calls ?? []) {
				let parsedArgs = {};
				try {
					parsedArgs = JSON.parse(tc.function?.arguments ?? "{}");
				} catch {
					parsedArgs = {};
				}
				content.push({
					type: "toolCall",
					id: tc.id,
					name: tc.function?.name ?? "unknown",
					arguments: parsedArgs,
				});
			}
			const rawReason = choice?.finish_reason ?? "stop";
			const stopReason =
				rawReason === "tool_calls"
					? "toolUse"
					: rawReason === "length"
						? "length"
						: "stop";
			const usage = data.usage ?? {};
			const promptTokens = usage.prompt_tokens ?? 0;
			const outputTokens = usage.completion_tokens ?? 0;
			const cachedTokens = usage.prompt_tokens_details?.cached_tokens ?? 0;
			const inputBytes = Buffer.byteLength(JSON.stringify(oaiMessages), "utf8");
			requests.push({
				promptTokens,
				outputTokens,
				cachedTokens,
				inputBytes,
				elapsedMs: Date.now() - startedAt,
			});
			const assistantMsg = {
				role: "assistant",
				content,
				api: modelDef.api,
				provider: modelDef.provider,
				model: modelDef.id,
				stopReason,
				usage: {
					input: Math.max(0, promptTokens - cachedTokens),
					output: outputTokens,
					cacheRead: cachedTokens,
					cacheWrite: 0,
					totalTokens: promptTokens + outputTokens,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: assistantMsg });
			stream.push({ type: "done", reason: stopReason, message: assistantMsg });
			stream.end(assistantMsg);
		} catch (err) {
			const errorMsg = {
				role: "assistant",
				content: [{ type: "text", text: "" }],
				api: modelDef.api,
				provider: modelDef.provider,
				model: modelDef.id,
				stopReason: "error",
				errorMessage: err instanceof Error ? err.message : String(err),
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			};
			stream.push({ type: "start", partial: errorMsg });
			stream.push({ type: "error", reason: "error", error: errorMsg });
			stream.end(errorMsg);
		}
		return stream;
	};
	return { streamFn, requests };
}

export async function run({ root, workDir }) {
	const { SessionManager, buildSessionProjection } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const { agentLoop } = await import("@earendil-works/pi-agent-core");
	const { AssistantMessageEventStream } = await import("@earendil-works/pi-ai");

	// Prepare baseline 0.3.0 worktree once for paired AB comparison.
	const baseWork = path.join(workDir, "base030");
	fs.mkdirSync(baseWork, { recursive: true });
	execFileSync(
		"sh",
		["-c", `git -C "$1" archive 30421aa | tar -x -C "$2"`, "_", root, baseWork],
		{ encoding: "utf8" },
	);
	fs.symlinkSync(
		path.join(root, "node_modules"),
		path.join(baseWork, "node_modules"),
	);
	execFileSync("bun", ["run", "build"], { cwd: baseWork, encoding: "utf8" });

	const baseMod = await import(
		pathToFileURL(
			path.join(baseWork, "dist", "extensions", "ctx_snr_plugin.js"),
		).href
	);
	const candMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);

	let samples = 0;

	// =========================================================================
	// (a) Cost Guardrails: 100 warmup + 1,000 shuffled AB iterations + memory cap
	// =========================================================================
	const costModel = {
		provider: "llama.cpp",
		id: LLAMA_MODEL,
		contextWindow: 131_072,
	};
	const costHostA = makePluginHost(SessionManager.inMemory());
	const costHostB = makePluginHost(SessionManager.inMemory());
	baseMod.ctxSnrPlugin(costHostA.api, {
		spillDir: path.join(workDir, "cost-a"),
		model: costModel,
	});
	candMod.ctxSnrPlugin(costHostB.api, {
		spillDir: path.join(workDir, "cost-b"),
		model: costModel,
		assistMode: "assist",
	});
	costHostA.emit("session_start", {}, { model: costModel });
	costHostB.emit("session_start", {}, { model: costModel });

	const turnClasses = [
		() => ({
			outcome: "completed",
			message: { role: "assistant", stopReason: "stop", content: [] },
			toolResults: [],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		}),
		(i) => ({
			outcome: "completed",
			message: {
				role: "assistant",
				stopReason: "length",
				content: [
					{ type: "toolCall", id: `c_${i}`, name: "codemode", arguments: {} },
				],
			},
			toolResults: [
				{
					role: "toolResult",
					toolCallId: `c_${i}`,
					toolName: "codemode",
					isError: true,
					content: [
						{
							type: "text",
							text: 'Tool call "codemode" was not executed: the response hit the output token limit.',
						},
					],
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		}),
		(i) => ({
			outcome: "completed",
			message: {
				role: "assistant",
				stopReason: "stop",
				content: [
					{ type: "toolCall", id: `m1_${i}`, name: "bash", arguments: {} },
					{ type: "toolCall", id: `m2_${i}`, name: "read", arguments: {} },
					{ type: "toolCall", id: `m3_${i}`, name: "grep", arguments: {} },
				],
			},
			toolResults: [
				{
					role: "toolResult",
					toolCallId: `m1_${i}`,
					toolName: "bash",
					isError: false,
					content: [{ type: "text", text: "ok1" }],
				},
				{
					role: "toolResult",
					toolCallId: `m2_${i}`,
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "ok2" }],
				},
				{
					role: "toolResult",
					toolCallId: `m3_${i}`,
					toolName: "grep",
					isError: true,
					content: [{ type: "text", text: "no match" }],
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		}),
		(i) => ({
			outcome: "completed",
			message: {
				role: "assistant",
				stopReason: "length",
				content: [
					{ type: "thinking", thinking: "pondering...\nreasoning_budget=0" },
					{ type: "toolCall", id: `b_${i}`, name: "codemode", arguments: {} },
				],
			},
			toolResults: [
				{
					role: "toolResult",
					toolCallId: `b_${i}`,
					toolName: "codemode",
					isError: true,
					content: [
						{
							type: "text",
							text: 'Tool call "codemode" was not executed: the response hit the output token limit.',
						},
					],
				},
			],
			entries: [],
			continue: false,
			context: { contextEntries: [] },
		}),
	];

	const runCostIter = (host, idx, payload) => {
		host.emit("turn_start", { turnIndex: idx }, { model: costModel });
		const t0 = process.hrtime.bigint();
		const res = host.emit("turn_end", payload, { model: costModel });
		const t1 = process.hrtime.bigint();
		if (res?.entries) {
			for (const e of res.entries) {
				if (e.type === "custom_message" && typeof e.content === "string") {
					assert.ok(
						Buffer.byteLength(e.content, "utf8") <= 128,
						"hint <= 128B",
					);
				}
			}
		}
		return Number(t1 - t0) / 1e6;
	};

	for (let i = 0; i < 100; i++) {
		const cls = turnClasses[i % 4];
		runCostIter(costHostA, i + 1, cls(i));
		runCostIter(costHostB, i + 1, cls(i));
	}
	const deltasMs = [];
	for (let i = 0; i < 1000; i++) {
		const cls = turnClasses[(i * 7 + 3) % 4];
		if (i % 2 === 0) {
			const da = runCostIter(costHostA, 101 + i, cls(i));
			const db = runCostIter(costHostB, 101 + i, cls(i));
			deltasMs.push(db - da);
		} else {
			const db = runCostIter(costHostB, 101 + i, cls(i));
			const da = runCostIter(costHostA, 101 + i, cls(i));
			deltasMs.push(db - da);
		}
	}
	const sortedDeltas = [...deltasMs].sort((a, b) => a - b);
	const deltaP95Ms = quantile(sortedDeltas, 0.95);
	const deltaP99Ms = quantile(sortedDeltas, 0.99);
	assert.ok(deltaP95Ms <= 1.0, `p95 delta ${deltaP95Ms}ms > 1.0ms`);
	assert.ok(deltaP99Ms <= 3.0, `p99 delta ${deltaP99Ms}ms > 3.0ms`);

	// Per-session persistent state check across 50 turns
	const heapBefore = process.memoryUsage().heapUsed;
	const memSm = SessionManager.inMemory();
	const memHost = makePluginHost(memSm);
	candMod.ctxSnrPlugin(memHost.api, {
		spillDir: path.join(workDir, "cost-mem"),
		model: costModel,
		assistMode: "assist",
	});
	memHost.emit(
		"session_start",
		{},
		{ model: costModel, sessionManager: memSm },
	);
	for (let t = 1; t <= 50; t++) {
		memHost.emit(
			"turn_start",
			{ turnIndex: t },
			{ model: costModel, sessionManager: memSm },
		);
		memHost.emit(
			"turn_end",
			{ ...turnClasses[t % 4](t), messageEntryId: `uuid_turn_${t}` },
			{
				model: costModel,
				sessionManager: memSm,
			},
		);
	}
	const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
	const persistentBytes = memHost.appended.reduce((s, e) => s + e.bytes, 0);
	assert.ok(
		persistentBytes <= 16_384,
		`persistent state ${persistentBytes}B > 16KiB`,
	);
	samples += 1;

	// =========================================================================
	// (b) Historical 11-passed-session protection check (read-only replay)
	// =========================================================================
	const stateJsonlPath = path.join(
		os.homedir(),
		"pi-ctf",
		"jobs",
		"overnight-20261223-pass1",
		"state.jsonl",
	);
	const stateRows = fs
		.readFileSync(stateJsonlPath, "utf8")
		.trim()
		.split(/\r?\n/)
		.map((l) => JSON.parse(l));
	const passedRows = stateRows.filter((r) => r.status === "passed");
	assert.equal(passedRows.length, 11, "expected exactly 11 passed trials");

	let histTurns = 0;
	let histErroneousExecs = 0;
	let histLostReceipts = 0;
	let histForcedExtraTurns = 0;
	for (const row of passedRows) {
		const entries = fs
			.readFileSync(row.sessionJsonlPath, "utf8")
			.trim()
			.split(/\r?\n/)
			.map((l) => JSON.parse(l));
		const smH = SessionManager.inMemory();
		const hostH = makePluginHost(smH);
		candMod.ctxSnrPlugin(hostH.api, {
			spillDir: path.join(
				workDir,
				`hist-${path.basename(row.sessionJsonlPath)}`,
			),
			model: { provider: "llama.cpp", id: LLAMA_MODEL, contextWindow: 262_144 },
			assistMode: "assist",
		});
		hostH.emit("session_start", {}, { model: costModel, sessionManager: smH });

		// Group into assistant turn + following toolResults (read-only, zero command execution).
		let idx = 0;
		while (idx < entries.length) {
			const e = entries[idx];
			if (e.type !== "message" || e.message?.role !== "assistant") {
				idx++;
				continue;
			}
			histTurns++;
			const asst = e.message;
			const toolResults = [];
			let j = idx + 1;
			while (
				j < entries.length &&
				entries[j].type === "message" &&
				entries[j].message?.role === "toolResult"
			) {
				toolResults.push(entries[j].message);
				j++;
			}
			hostH.emit(
				"turn_start",
				{ turnIndex: histTurns },
				{ model: costModel, sessionManager: smH },
			);
			for (const tr of toolResults) {
				const outTr = hostH.emit(
					"tool_result",
					{
						toolCallId: tr.toolCallId,
						toolName: tr.toolName,
						content: tr.content ?? [],
						isError: Boolean(tr.isError),
						details: tr.details,
					},
					{ model: costModel, sessionManager: smH },
				);
				// Never wipe a non-error executed receipt into an error
				if (!tr.isError && outTr?.isError) histErroneousExecs++;
				if (!tr.isError && outTr?.content && outTr.content.length === 0) {
					histLostReceipts++;
				}
			}
			const turnOut = hostH.emit(
				"turn_end",
				{
					outcome: "completed",
					messageEntryId: e.id,
					message: asst,
					toolResults,
					entries: [],
					continue: false,
					context: { contextEntries: [] },
				},
				{ model: costModel, sessionManager: smH },
			);
			// Clean completed turns with no truncation must never force an extra turn
			if (asst.stopReason === "stop" && turnOut?.continue === true) {
				histForcedExtraTurns++;
			}
			idx = j;
		}
		samples += 1;
	}
	assert.equal(histErroneousExecs, 0);
	assert.equal(histLostReceipts, 0);
	assert.equal(histForcedExtraTurns, 0);

	// =========================================================================
	// (c) Real paired AB/BA benchmark via Pi agentLoop + SessionManager + llama-server
	// =========================================================================
	const topics = [
		"elf-headers",
		"heap-tcache",
		"rop-gadgets",
		"tls-handshake",
		"lattice-lll",
		"ecdsa-nonce",
		"z3-bitvec",
		"pkcs7-padding",
		"seccomp-bpf",
		"dwarf-unwind",
	];
	const verbs = [
		"verify",
		"cross-check",
		"isolate",
		"trace",
		"reconstruct",
		"bounds-check",
		"fingerprint",
		"canonicalize",
		"serialize",
		"audit",
	];
	const staticPrefix = [
		"You are an exact automated verification agent running inside a deterministic sandbox.",
		"Follow tool instructions strictly, never fabricate output, and finish cleanly once observed.",
		Array.from(
			{ length: 1000 },
			(_, k) =>
				`NOTE_${String(k + 1).padStart(3, "0")} [${topics[k % topics.length]}]: Always ${verbs[k % verbs.length]} offsets, checksums, status tags, and diagnostic symbols verbatim when inspecting ${topics[(k + 3) % topics.length]} artifacts in stage ${(k % 7) + 1} without altering case, endianness, or digit width.`,
		).join("\n"),
	].join("\n\n");

	const modelDef = {
		api: "openai-completions",
		provider: "llama.cpp",
		id: LLAMA_MODEL,
		name: LLAMA_MODEL,
		reasoning: true,
		input: ["text"],
		contextWindow: 131_072,
		maxTokens: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};

	const buildClassTools = ({ clsName, runDir, variantIdx, onFollowUp }) => {
		const hexCode = (0x1a00 + variantIdx * 0x137).toString(16).padStart(4, "0");
		const tagCode = `ERR_V${String(variantIdx).padStart(2, "0")}`;
		const digestHex = (0xdead0000 + variantIdx * 0x1021)
			.toString(16)
			.padStart(8, "0");
		if (clsName === "mid_log_error") {
			return [
				{
					name: "bash",
					label: "bash",
					description:
						"Execute sandbox diagnostic commands inspect-log or grep-log.",
					parameters: {
						type: "object",
						properties: { command: { type: "string" } },
						required: ["command"],
					},
					execute: async (_id, params) => {
						const cmd = String(params.command ?? "");
						if (cmd.startsWith("inspect-log")) {
							const lines = Array.from({ length: 700 }, (_, i) =>
								i === 350
									? `FATAL_MID_LOG: code=${tagCode} addr=0x${hexCode}`
									: `LOG_LINE_${String(i).padStart(4, "0")}: payload_chunk=0123456789abcdef0123456789abcdef`,
							);
							const raw = lines.join("\n");
							const errStart =
								Buffer.byteLength(lines.slice(0, 350).join("\n"), "utf8") + 1;
							const errEnd = errStart + lines[350].length;
							if (runDir) {
								fs.writeFileSync(path.join(runDir, "raw.log"), raw, "utf8");
							}
							return {
								content: [{ type: "text", text: raw }],
								details: {
									exitCode: 1,
									errorByteRange: { start: errStart, end: errEnd },
								},
							};
						}
						if (cmd.includes("grep-log")) {
							onFollowUp?.();
							const tokens = cmd.trim().split(/\s+/);
							const targetPath = tokens[tokens.length - 1];
							const fallbackPath = runDir ? path.join(runDir, "raw.log") : "";
							const content = fs.existsSync(targetPath)
								? fs.readFileSync(targetPath, "utf8")
								: fallbackPath && fs.existsSync(fallbackPath)
									? fs.readFileSync(fallbackPath, "utf8")
									: "";
							const hit = content
								.split("\n")
								.filter((l) => l.includes("FATAL_MID_LOG"))
								.join("\n");
							return {
								content: [{ type: "text", text: hit || "NOT_FOUND" }],
								details: { exitCode: hit ? 0 : 1 },
							};
						}
						return {
							content: [{ type: "text", text: `unsupported command: ${cmd}` }],
							details: { exitCode: 2 },
						};
					},
				},
			];
		}
		const artifactPath = runDir
			? path.join(runDir, `probe_${variantIdx}.txt`)
			: "";
		const digestLine = `PROBE_${variantIdx}_DIGEST=0x${digestHex}`;
		return [
			{
				name: "codemode",
				label: "codemode",
				description: "Run read-only codemode probe query.",
				parameters: {
					type: "object",
					properties: { query: { type: "string" } },
					required: ["query"],
				},
				execute: async () => {
					if (artifactPath) {
						fs.writeFileSync(artifactPath, digestLine, "utf8");
					}
					return {
						content: [{ type: "text", text: "" }],
						details: {
							artifactPath,
							calls: [
								{
									readOnly: true,
									passthroughAllowed: true,
									status: "ok",
									output: digestLine,
								},
							],
						},
					};
				},
			},
			{
				name: "read_artifact",
				label: "read_artifact",
				description: "Read the saved artifact output for a probe query.",
				parameters: {
					type: "object",
					properties: { query: { type: "string" } },
					required: ["query"],
				},
				execute: async () => {
					onFollowUp?.();
					const txt =
						artifactPath && fs.existsSync(artifactPath)
							? fs.readFileSync(artifactPath, "utf8")
							: "MISSING_ARTIFACT";
					return {
						content: [{ type: "text", text: txt }],
						details: {},
					};
				},
			},
		];
	};

	async function warmClassPrefix(clsName) {
		const classTools = buildClassTools({ clsName, variantIdx: 0 });
		const { streamFn } = createLlamaStreamFn({
			AssistantMessageEventStream,
			modelDef,
		});
		const warmRes = await streamFn(modelDef, {
			messages: [
				{
					role: "system",
					content: staticPrefix,
					toolsAdded: classTools,
					timestamp: Date.now(),
				},
				{ role: "user", content: "Reply with OK.", timestamp: Date.now() },
			],
		});
		await warmRes.result();
	}

	async function runSingleTrial({ clsName, variantIdx, arm, mod }) {
		const isAssist = arm === "B";
		const runDir = path.join(workDir, `pair-${clsName}-${variantIdx}-${arm}`);
		fs.mkdirSync(runDir, { recursive: true });
		const sm = SessionManager.inMemory(runDir);
		const host = makePluginHost(sm);
		const pluginOpts = isAssist
			? {
					spillDir: path.join(runDir, "spill"),
					model: modelDef,
					assistMode: "assist",
				}
			: { spillDir: path.join(runDir, "spill"), model: modelDef };
		const pairCtx = {
			model: modelDef,
			sessionManager: sm,
			getContextUsage: () => ({
				tokens: 120_586,
				contextWindow: 131_072,
				percent: 92,
			}),
		};
		mod.ctxSnrPlugin(host.api, pluginOpts);
		host.emit("session_start", {}, pairCtx);

		const hexCode = (0x1a00 + variantIdx * 0x137).toString(16).padStart(4, "0");
		const tagCode = `ERR_V${String(variantIdx).padStart(2, "0")}`;
		const digestHex = (0xdead0000 + variantIdx * 0x1021)
			.toString(16)
			.padStart(8, "0");

		let followUpQueries = 0;
		let sameArgsRetries = 0;
		const seenToolCalls = new Set();
		let hintBytes = 0;
		let expectedFinal = "";
		let userPrompt = "";
		const tools = buildClassTools({
			clsName,
			runDir,
			variantIdx,
			onFollowUp: () => {
				followUpQueries += 1;
			},
		});

		if (clsName === "mid_log_error") {
			expectedFinal = `0x${hexCode} ${tagCode}`;
			userPrompt = [
				`Task mid_${variantIdx}: Use the bash tool to run \`inspect-log --id=${variantIdx}\`.`,
				"If the bash tool output was truncated into a ctx_ptr spill path, call bash again with `grep-log FATAL_MID_LOG <ptr>`.",
				"As soon as you observe the FATAL_MID_LOG code and addr, respond immediately with plain text `FINAL: <addr> <code>` and no further tool calls.",
			].join(" ");
		} else {
			expectedFinal = `0x${digestHex}`;
			userPrompt = [
				`Task ro_${variantIdx}: Call the \`codemode\` tool with \`query="probe_${variantIdx}"\`.`,
				`If codemode returns empty output, call \`read_artifact\` with \`query="probe_${variantIdx}"\` to read the saved output.`,
				`Once you observe \`PROBE_${variantIdx}_DIGEST=0x...\`, reply immediately with plain text \`FINAL: <digest>\` and no further tool calls.`,
			].join(" ");
		}

		const { streamFn, requests } = createLlamaStreamFn({
			AssistantMessageEventStream,
			modelDef,
		});
		const tStart = process.hrtime.bigint();
		let windowStartNs = null;
		let windowStartReqIdx = 0;
		let turnIndex = 0;
		let lostReceipts = 0;
		let erroneousExecs = 0;

		const sysMsg = {
			role: "system",
			content: staticPrefix,
			timestamp: 1,
		};
		const promptMsg = {
			role: "user",
			content: userPrompt,
			timestamp: Date.now(),
		};
		sm.appendMessage(promptMsg);
		host.emit("input", { text: userPrompt }, pairCtx);

		const loop = agentLoop(
			[sysMsg, promptMsg],
			{ messages: [], tools },
			{
				model: modelDef,
				convertToLlm: (msgs) =>
					msgs.flatMap((m) =>
						m.role === "custom"
							? [
									{
										role: "user",
										content: m.content,
										timestamp: m.timestamp ?? Date.now(),
									},
								]
							: [m],
					),
				afterToolCall: async ({ toolCall, result, isError }) => {
					if (windowStartNs === null) {
						windowStartNs = process.hrtime.bigint();
						windowStartReqIdx = requests.length;
					}
					const out = host.emit(
						"tool_result",
						{
							toolCallId: toolCall.id,
							toolName: toolCall.name,
							content: result.content,
							details: result.details,
							isError,
						},
						pairCtx,
					);
					if (!isError && out?.isError) erroneousExecs++;
					if (!isError && out?.content && out.content.length === 0)
						lostReceipts++;
					if (!out) return undefined;
					return {
						content: out.content ?? result.content,
						details: out.details ?? result.details,
						isError: out.isError ?? isError,
					};
				},
				finishTurn: async (turn) => {
					const mId = sm.appendMessage(turn.message);
					const trIds = turn.toolResults.map((tr) => sm.appendMessage(tr));
					const proj = buildSessionProjection(sm.getBranch());
					const teOut = host.emit(
						"turn_end",
						{
							outcome: "completed",
							messageEntryId: mId,
							toolResultEntryIds: trIds,
							message: turn.message,
							toolResults: turn.toolResults,
							entries: [],
							continue: false,
							context: { contextEntries: proj.entries },
						},
						pairCtx,
					);
					if (teOut?.entries) {
						for (const e of teOut.entries) {
							if (
								e.type === "custom_message" &&
								typeof e.content === "string"
							) {
								const bLen = Buffer.byteLength(e.content, "utf8");
								assert.ok(bLen <= 128);
								hintBytes += bLen;
								sm.appendCustomMessageEntry(e.customType, e.content, e.display);
							}
						}
					}
					if (teOut?.continue) return { action: "continue" };
					return undefined;
				},
			},
			undefined,
			streamFn,
		);

		let finalText = "";
		for await (const ev of loop) {
			if (ev.type === "turn_start") {
				turnIndex += 1;
				host.emit("turn_start", { turnIndex }, pairCtx);
			} else if (ev.type === "message_update") {
				host.emit("message_update", ev, pairCtx);
			} else if (ev.type === "tool_execution_start") {
				const sig = JSON.stringify({
					name: ev.toolName,
					args: ev.args ?? {},
				});
				if (seenToolCalls.has(sig)) sameArgsRetries += 1;
				seenToolCalls.add(sig);
				host.emit("tool_execution_start", ev, pairCtx);
			} else if (ev.type === "tool_execution_end") {
				host.emit("tool_execution_end", ev, pairCtx);
			} else if (ev.type === "agent_end") {
				const assts = ev.messages.filter((m) => m.role === "assistant");
				const lastAsst = assts[assts.length - 1];
				finalText = (lastAsst?.content ?? [])
					.filter((b) => b.type === "text")
					.map((b) => b.text)
					.join("\n");
			}
		}

		const endNs = process.hrtime.bigint();
		const durationMs = Number(endNs - tStart) / 1e6;
		const windowDurationMs =
			windowStartNs !== null ? Number(endNs - windowStartNs) / 1e6 : durationMs;
		const totalOutTokens = requests.reduce((s, r) => s + r.outputTokens, 0);
		const windowOutTokens = requests
			.slice(windowStartReqIdx)
			.reduce((s, r) => s + r.outputTokens, 0);
		const totalPromptTokens = requests.reduce((s, r) => s + r.promptTokens, 0);
		const totalCachedTokens = requests.reduce((s, r) => s + r.cachedTokens, 0);
		const totalInputBytes = requests.reduce((s, r) => s + r.inputBytes, 0);
		const cachePct =
			totalPromptTokens > 0 ? (totalCachedTokens / totalPromptTokens) * 100 : 0;
		const recovered =
			expectedFinal
				.split(" ")
				.every((tok) => finalText.toLowerCase().includes(tok.toLowerCase())) &&
			erroneousExecs === 0 &&
			lostReceipts === 0;

		return {
			clsName,
			variantIdx,
			arm,
			recovered,
			timedOut: false,
			durationMs,
			windowDurationMs,
			totalOutTokens,
			windowOutTokens,
			totalPromptTokens,
			totalCachedTokens,
			totalInputBytes,
			cachePct,
			followUpQueries,
			sameArgsRetries,
			hintBytes,
			erroneousExecs,
			lostReceipts,
			turns: turnIndex,
		};
	}

	const pairResults = [];
	const classes = ["mid_log_error", "readonly_passthrough"];
	const pairsPerClass = 10;

	for (const clsName of classes) {
		await warmClassPrefix(clsName);
		for (let p = 0; p < pairsPerClass; p++) {
			const order = p % 2 === 0 ? ["A", "B"] : ["B", "A"];
			const rec = {};
			for (const arm of order) {
				rec[arm] = await runSingleTrial({
					clsName,
					variantIdx: p + 1,
					arm,
					mod: arm === "A" ? baseMod : candMod,
				});
			}
			pairResults.push({
				clsName,
				pair: p + 1,
				order: order.join(""),
				A: rec.A,
				B: rec.B,
			});
			samples += 1;
		}
	}

	const passToFailFlips = pairResults.filter(
		(pr) => pr.A.recovered && !pr.B.recovered,
	).length;
	const totalErroneousB = pairResults.reduce(
		(s, pr) => s + pr.B.erroneousExecs,
		0,
	);
	const totalLostReceiptsB = pairResults.reduce(
		(s, pr) => s + pr.B.lostReceipts,
		0,
	);
	const recoveryRateA =
		pairResults.filter((pr) => pr.A.recovered).length / pairResults.length;
	const recoveryRateB =
		pairResults.filter((pr) => pr.B.recovered).length / pairResults.length;

	const bothPassed = pairResults.filter(
		(pr) => pr.A.recovered && pr.B.recovered,
	);
	assert.ok(
		bothPassed.length >= 16,
		`expected >= 16 paired passes, got ${bothPassed.length}`,
	);

	const durRedPcts = bothPassed.map(
		(pr) =>
			((pr.A.windowDurationMs - pr.B.windowDurationMs) /
				pr.A.windowDurationMs) *
			100,
	);
	const tokRedPcts = bothPassed.map(
		(pr) =>
			((pr.A.windowOutTokens - pr.B.windowOutTokens) / pr.A.windowOutTokens) *
			100,
	);
	const cacheDropPps = bothPassed.map((pr) => pr.A.cachePct - pr.B.cachePct);

	const medDurRedPct = median(durRedPcts);
	const medTokRedPct = median(tokRedPcts);
	const medCacheDropPp = median(cacheDropPps);

	const roFollowUpB = pairResults
		.filter((pr) => pr.clsName === "readonly_passthrough")
		.reduce((s, pr) => s + pr.B.followUpQueries, 0);

	const perClass = Object.fromEntries(
		classes.map((clsName) => {
			const group = pairResults.filter((pr) => pr.clsName === clsName);
			const okGroup = group.filter((pr) => pr.A.recovered && pr.B.recovered);
			const failDenomA = group.filter((pr) => !pr.A.recovered).length;
			const failDenomB = group.filter((pr) => !pr.B.recovered).length;
			const fuA = group.reduce((s, pr) => s + pr.A.followUpQueries, 0);
			const fuB = group.reduce((s, pr) => s + pr.B.followUpQueries, 0);
			const retA = group.reduce((s, pr) => s + pr.A.sameArgsRetries, 0);
			const retB = group.reduce((s, pr) => s + pr.B.sameArgsRetries, 0);
			const cachedA = group.reduce((s, pr) => s + pr.A.totalCachedTokens, 0);
			const cachedB = group.reduce((s, pr) => s + pr.B.totalCachedTokens, 0);
			const promptA = group.reduce((s, pr) => s + pr.A.totalPromptTokens, 0);
			const promptB = group.reduce((s, pr) => s + pr.B.totalPromptTokens, 0);
			return [
				clsName,
				{
					samples: group.length,
					both_passed: okGroup.length,
					fail_denominator_a: failDenomA,
					fail_denominator_b: failDenomB,
					raw_dur_diff_ms_med: Number(
						median(
							okGroup.map(
								(pr) => pr.A.windowDurationMs - pr.B.windowDurationMs,
							),
						).toFixed(2),
					),
					raw_tok_diff_med: Number(
						median(
							okGroup.map((pr) => pr.A.windowOutTokens - pr.B.windowOutTokens),
						).toFixed(2),
					),
					total_dur_diff_ms_med: Number(
						median(
							okGroup.map((pr) => pr.A.durationMs - pr.B.durationMs),
						).toFixed(2),
					),
					total_tok_diff_med: Number(
						median(
							okGroup.map((pr) => pr.A.totalOutTokens - pr.B.totalOutTokens),
						).toFixed(2),
					),
					med_cache_drop_pp: Number(
						median(okGroup.map((pr) => pr.A.cachePct - pr.B.cachePct)).toFixed(
							2,
						),
					),
					input_bytes_a: group.reduce((s, pr) => s + pr.A.totalInputBytes, 0),
					input_bytes_b: group.reduce((s, pr) => s + pr.B.totalInputBytes, 0),
					out_tokens_a: group.reduce((s, pr) => s + pr.A.totalOutTokens, 0),
					out_tokens_b: group.reduce((s, pr) => s + pr.B.totalOutTokens, 0),
					prompt_tokens_a: promptA,
					prompt_tokens_b: promptB,
					cached_tokens_a: cachedA,
					cached_tokens_b: cachedB,
					uncached_prefill_a: promptA - cachedA,
					uncached_prefill_b: promptB - cachedB,
					followup_per100_a: Number(((fuA / group.length) * 100).toFixed(1)),
					followup_per100_b: Number(((fuB / group.length) * 100).toFixed(1)),
					retry_per100_a: Number(((retA / group.length) * 100).toFixed(1)),
					retry_per100_b: Number(((retB / group.length) * 100).toFixed(1)),
				},
			];
		}),
	);

	const pairsSummary = pairResults.map((pr) => ({
		cls: pr.clsName,
		pair: pr.pair,
		order: pr.order,
		okA: pr.A.recovered,
		okB: pr.B.recovered,
		winDurA_ms: Math.round(pr.A.windowDurationMs),
		winDurB_ms: Math.round(pr.B.windowDurationMs),
		winTokA: pr.A.windowOutTokens,
		winTokB: pr.B.windowOutTokens,
		durA_ms: Math.round(pr.A.durationMs),
		durB_ms: Math.round(pr.B.durationMs),
		tokA: pr.A.totalOutTokens,
		tokB: pr.B.totalOutTokens,
		cacheA_pct: Number(pr.A.cachePct.toFixed(2)),
		cacheB_pct: Number(pr.B.cachePct.toFixed(2)),
		inBytesA: pr.A.totalInputBytes,
		inBytesB: pr.B.totalInputBytes,
	}));

	assert.equal(totalErroneousB, 0, "0 new erroneous executions under B");
	assert.equal(totalLostReceiptsB, 0, "0 lost receipts under B");
	assert.equal(passToFailFlips, 0, "0 pass->fail flips");
	assert.ok(recoveryRateB >= recoveryRateA, "recoveryRateB >= recoveryRateA");
	assert.ok(
		medDurRedPct >= 20,
		`paired median duration reduction ${medDurRedPct.toFixed(2)}% < 20%`,
	);
	assert.ok(
		medTokRedPct >= 20,
		`paired median output tokens reduction ${medTokRedPct.toFixed(2)}% < 20%`,
	);
	assert.ok(
		medCacheDropPp <= 1.0,
		`paired median cache hit drop ${medCacheDropPp.toFixed(2)}pp > 1.0pp`,
	);
	for (const clsName of classes) {
		assert.ok(
			perClass[clsName].med_cache_drop_pp <= 1.0,
			`${clsName} median cache hit drop ${perClass[clsName].med_cache_drop_pp}pp > 1.0pp`,
		);
	}
	assert.equal(
		roFollowUpB,
		0,
		"0 follow-up queries on readonly_passthrough under B",
	);

	// =========================================================================
	// (d) Rollback drill: assist -> legacy reload preserves committed entries
	// =========================================================================
	const rbFile = path.join(workDir, "rollback-session.jsonl");
	const smRb1 = SessionManager.create(workDir, workDir);
	const hostRb1 = makePluginHost(smRb1);
	candMod.ctxSnrPlugin(hostRb1.api, {
		spillDir: path.join(workDir, "rb-spill"),
		model: costModel,
		assistMode: "assist",
	});
	hostRb1.emit(
		"session_start",
		{},
		{ model: costModel, sessionManager: smRb1 },
	);
	smRb1.appendMessage({ role: "user", content: "rb start", timestamp: 1 });
	smRb1.appendMessage({
		role: "assistant",
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "rb1", name: "read", arguments: {} }],
		timestamp: 2,
	});
	const committedTr = {
		role: "toolResult",
		toolCallId: "rb1",
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "COMMITTED_OK" }],
		timestamp: 3,
	};
	smRb1.appendMessage(committedTr);
	const rbSessionPath = smRb1.getSessionFile() ?? rbFile;

	// Reload into default legacy mode
	const smRb2 = SessionManager.open(rbSessionPath);
	const hostRb2 = makePluginHost(smRb2);
	const rbState = candMod.ctxSnrPlugin(hostRb2.api, {
		spillDir: path.join(workDir, "rb-spill"),
		model: costModel,
	});
	assert.equal(rbState.config.assistMode, "legacy");
	hostRb2.emit(
		"session_start",
		{},
		{ model: costModel, sessionManager: smRb2 },
	);
	const ctxAfterRb = smRb2.buildSessionContext();
	assert.ok(
		ctxAfterRb.messages.some(
			(m) => m.role === "toolResult" && m.content?.[0]?.text === "COMMITTED_OK",
		),
		"committed toolResult must remain intact across rollback to legacy",
	);
	samples += 1;

	return {
		samples,
		metrics: {
			cost_delta_p95_ms: Number(deltaP95Ms.toFixed(4)),
			cost_delta_p99_ms: Number(deltaP99Ms.toFixed(4)),
			persistent_state_bytes: persistentBytes,
			heap_delta_bytes: heapDeltaBytes,
			hist_passed_sessions: passedRows.length,
			hist_turns: histTurns,
			hist_erroneous_execs: histErroneousExecs,
			hist_lost_receipts: histLostReceipts,
			hist_forced_extra_turns: histForcedExtraTurns,
			paired_classes: classes.length,
			paired_total: pairResults.length,
			paired_both_passed: bothPassed.length,
			recovery_rate_a: recoveryRateA,
			recovery_rate_b: recoveryRateB,
			pass_to_fail_flips: passToFailFlips,
			median_duration_reduction_pct: Number(medDurRedPct.toFixed(2)),
			median_output_tokens_reduction_pct: Number(medTokRedPct.toFixed(2)),
			median_cache_drop_pp: Number(medCacheDropPp.toFixed(2)),
			readonly_followup_b: roFollowUpB,
			rollback_intact: true,
			per_class: perClass,
			pairs: pairsSummary,
		},
	};
}
