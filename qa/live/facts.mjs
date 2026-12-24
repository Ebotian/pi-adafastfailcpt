import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);

	let samples = 0;
	const policy = cfgMod.deriveCtxPolicy({ contextWindow: 131_072 });
	const spillDirA = path.join(workDir, "spill-a");
	const spillDirB = path.join(workDir, "spill-b");

	// 1. Mid-log error snippet extraction on real disk spill (Example 2 of 01-actions.typ).
	const lines = Array.from({ length: 700 }, (_, i) =>
		i === 350
			? "FATAL_MID_LOG: segfault at 0xdeadbeef in handler(x=42)"
			: `LOG_LINE_${String(i).padStart(4, "0")}: regular payload chunk value=1234567890abcdef`,
	);
	const rawLog = lines.join("\n");
	const errByteStart =
		Buffer.byteLength(lines.slice(0, 350).join("\n"), "utf8") + 1;
	const admRes = admMod.admitToolOutput({
		rawText: rawLog,
		turnIndex: 1,
		callId: "mid_err_1",
		policy,
		occupancy: 0.92,
		spillDir: spillDirA,
		sessionId: "sess_alpha",
		errorByteRange: { start: errByteStart, end: errByteStart + 25 },
	});
	assert.equal(admRes.spilled, true);
	assert.ok(fs.existsSync(admRes.writtenHostPath));
	assert.equal(fs.readFileSync(admRes.writtenHostPath, "utf8"), rawLog);
	assert.ok(admRes.text.includes("LOG_LINE_0349:"));
	assert.ok(admRes.text.includes("FATAL_MID_LOG:"));
	assert.ok(admRes.text.includes("LOG_LINE_0351:"));
	assert.ok(Buffer.byteLength(admRes.text, "utf8") <= admRes.budgetBytes);
	assert.equal(admRes.text.match(/"ctx_ptr":true/g)?.length ?? 0, 1);
	samples += 1;

	// 2. Mixed text + image blocks preserve PNG bytes byte-for-byte + error snippet + zero cross-session leak.
	const fakePng = Buffer.from(
		"89504e470d0a1a0a0000000d49484452",
		"hex",
	).toString("base64");
	const mixed = admMod.admitMixedToolBlocks({
		blocks: [
			{ type: "image", mimeType: "image/png", data: fakePng },
			{ type: "text", text: rawLog },
		],
		turnIndex: 2,
		callId: "mixed_mid",
		policy,
		occupancy: 0.92,
		spillDir: spillDirA,
		sessionId: "sess_alpha",
		exitCode: 1,
		errorByteRange: { start: errByteStart, end: errByteStart + 25 },
	});
	assert.equal(mixed.spilled, true);
	assert.equal(mixed.blocks[0].type, "image");
	assert.equal(mixed.blocks[0].data, fakePng);
	assert.ok(mixed.blocks[1].text.includes("FATAL_MID_LOG:"));
	assert.ok(mixed.blocks[1].text.includes('"exit_code":1'));
	// Cross-session read deref check: session B cannot claim session A's pointer as its own deref if mismatched spillDir.
	const cross = admMod.isSpillDerefCommand(
		`cat ${admRes.ctxPtr.ptr}`,
		undefined,
		spillDirB,
	);
	assert.equal(cross, false, "cross-session spillDir must not match");
	samples += 1;

	// 3. Single read-only passthrough positive vs negative controls (Example 1 of 01-actions.typ).
	const handlers = new Map();
	const api = {
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		appendEntry: () => {},
	};
	const model = { provider: "llama.cpp", id: "local", contextWindow: 131_072 };
	ctxMod.ctxSnrPlugin(api, {
		spillDir: spillDirA,
		model,
		assistMode: "assist",
	});
	const emitTool = (ev) => {
		let res;
		for (const fn of handlers.get("tool_result") ?? []) res = fn(ev, { model });
		return res;
	};

	const passPos = emitTool({
		toolName: "codemode",
		toolCallId: "p_pos",
		content: [{ type: "text", text: "" }],
		details: {
			calls: [
				{
					readOnly: true,
					passthroughAllowed: true,
					status: "ok",
					output: "AUTHORIZED_VALUE_999",
				},
			],
		},
	});
	assert.equal(passPos.content[0].text, "AUTHORIZED_VALUE_999");

	// Negative: suppressed, multi-call, unknown visibility -> zero passthrough (undefined).
	for (const badDetails of [
		{
			outputSuppressed: true,
			calls: [
				{
					readOnly: true,
					passthroughAllowed: true,
					status: "ok",
					output: "SECRET",
				},
			],
		},
		{
			calls: [
				{ readOnly: true, passthroughAllowed: true, status: "ok", output: "A" },
				{ readOnly: true, passthroughAllowed: true, status: "ok", output: "B" },
			],
		},
		{
			calls: [{ readOnly: true, status: "ok", output: "UNKNOWN_VIS" }],
		},
	]) {
		const neg = emitTool({
			toolName: "codemode",
			toolCallId: "p_neg",
			content: [{ type: "text", text: "" }],
			details: badDetails,
		});
		assert.equal(
			neg,
			undefined,
			"unauthorized/multi/suppressed must not passthrough",
		);
	}
	samples += 4;

	// 4. Codemode timeout co-budget preserves completed call results & failure flag.
	const fitted = wdMod.fitContentAndCodemodeSummary({
		content: [
			{ type: "image", mimeType: "image/png", data: fakePng },
			{ type: "text", text: rawLog },
		],
		details: {
			calls: [
				{ name: "read", status: "ok", output: "v1" },
				{ name: "bash", status: "error", output: "timed out" },
			],
		},
		scriptTimeoutMs: 5000,
		windowBudgetBytes: 2048,
		spillDir: spillDirA,
		sessionId: "sess_alpha",
		callId: "cm_to",
	});
	assert.ok(fitted);
	assert.equal(fitted.content[0].data, fakePng);
	assert.ok(fitted.summary.includes('"timed_out":true'));
	samples += 1;

	return {
		samples,
		metrics: {
			mid_log_error_included: true,
			png_preserved_exact: true,
			passthrough_pos_ok: true,
			passthrough_neg_blocked: 3,
			co_budget_ok: true,
		},
	};
}
