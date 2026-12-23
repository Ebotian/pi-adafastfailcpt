import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

export async function run({ root, workDir }) {
	const ctxMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "ctx_snr_plugin.js"))
			.href
	);
	const ffMod = await import(
		pathToFileURL(path.join(root, "dist", "extensions", "fail_fast_plugin.js"))
			.href
	);
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	const spillDir = path.join(workDir, "mixed-spill");
	const img = { type: "image", mimeType: "image/png", data: PNG_1X1 };
	const t = (text) => ({ type: "text", text });
	let samples = 0;

	// 1. Validate real PNG binary header bytes.
	const pngBytes = Buffer.from(PNG_1X1, "base64");
	assert.deepEqual(
		Array.from(pngBytes.subarray(0, 8)),
		[137, 80, 78, 71, 13, 10, 26, 10],
	);
	samples += 1;

	// 2. AFTER stays strictly after image, and joined bytes stay <= 4096.
	const order = wdMod.fitContentAndCodemodeSummary({
		content: [t("前".repeat(1400)), img, t("AFTER")],
		details: { calls: [{ id: "1", name: "read", status: "ok" }] },
		windowBudgetBytes: 4096,
		spillDir,
		sessionId: "s_ord",
	});
	assert.ok(order);
	const imgIdx = order.content.findIndex((b) => b.type === "image");
	assert.ok(imgIdx > 0);
	assert.ok(!order.content[0].text.includes("AFTER"));
	assert.deepEqual(Buffer.from(order.content[imgIdx].data, "base64"), pngBytes);
	const parts = order.content
		.filter((b) => b.type === "text")
		.map((b) => b.text);
	assert.ok(admMod.measureTextView(parts) <= 4096);
	samples += 1;

	// 3. Tiny windowBudgetBytes=256 fails closed returning null (no fabricated oversize output).
	const tiny = wdMod.fitContentAndCodemodeSummary({
		content: [t("x".repeat(300))],
		details: { calls: [{ id: "1", name: "read", status: "ok" }] },
		windowBudgetBytes: 256,
		spillDir,
		sessionId: "s_tiny",
	});
	assert.equal(tiny, null);
	samples += 1;

	// 4. Both plugin load orders (ctx->ff and ff->ctx): single summary, mirrored structuredContent.output, PNG intact.
	const runOrder = async (ctxFirst) => {
		const handlers = new Map();
		const api = {
			on: (ev, fn) => {
				const list = handlers.get(ev) ?? [];
				list.push(fn);
				handlers.set(ev, list);
			},
			registerFlag: () => {},
			getFlag: () => undefined,
			registerTool: () => {},
			appendEntry: () => {},
		};
		const model = { contextWindow: 4096 };
		if (ctxFirst) {
			ctxMod.ctxSnrPlugin(api, { model, spillDir });
			await ffMod.failFastPlugin(api, { spillDir });
		} else {
			await ffMod.failFastPlugin(api, { spillDir });
			ctxMod.ctxSnrPlugin(api, { model, spillDir });
		}
		for (const fn of handlers.get("session_start") ?? []) {
			fn({}, { model });
		}
		const big = `${"a".repeat(10000)}\nScript error:\nScript timed out after 500 ms`;
		const ev = {
			toolName: "codemode",
			toolCallId: `ord_${ctxFirst}`,
			isError: true,
			input: { code: '// @options: {"timeout_ms":500}\ntext(1)' },
			details: { calls: [{ id: "1", name: "read", status: "ok" }] },
			content: [t(big), img],
			structuredContent: { output: big, keepMeta: 42 },
		};
		const cur = { ...ev };
		for (const fn of handlers.get("tool_result") ?? []) {
			const res = fn(cur, { model });
			if (res?.content !== undefined) {
				cur.content = res.content;
				if (res.structuredContent === undefined) delete cur.structuredContent;
			}
			if (res?.structuredContent !== undefined) {
				cur.structuredContent = res.structuredContent;
			}
		}
		const summaryBlocks = cur.content.filter(
			(b) =>
				b.type === "text" &&
				b.text.startsWith('{"domain":"program","timed_out":true'),
		);
		assert.equal(summaryBlocks.length, 1, `ctxFirst=${ctxFirst} summary count`);
		assert.equal(cur.structuredContent.keepMeta, 42);
		assert.ok(
			cur.structuredContent.output.length < 10000,
			`ctxFirst=${ctxFirst} structured output not shrunk: ${cur.structuredContent.output.length}`,
		);
		const outImg = cur.content.find((b) => b.type === "image");
		assert.deepEqual(Buffer.from(outImg.data, "base64"), pngBytes);
		// Nested call bypasses both plugins.
		const nested = { ...ev, parentToolCallId: "parent-1" };
		for (const fn of handlers.get("tool_result") ?? []) {
			assert.equal(fn(nested, { model }), undefined);
		}
	};

	await runOrder(true);
	await runOrder(false);
	samples += 2;

	// 5. Long spillDir (> 400 bytes) fails closed without leaving orphan files.
	const longDir = path.join(workDir, ...Array(5).fill("d".repeat(85)));
	const longRes = wdMod.fitContentAndCodemodeSummary({
		content: [t("x".repeat(5000))],
		details: { calls: [{ id: "1", name: "read", status: "ok" }] },
		windowBudgetBytes: 300,
		spillDir: longDir,
	});
	assert.equal(longRes, null);
	assert.equal(fs.existsSync(longDir) ? fs.readdirSync(longDir).length : 0, 0);
	samples += 1;

	return {
		samples,
		metrics: {
			png_preserved_exact: true,
			after_stays_after_image: true,
			tiny_256_failed_closed: true,
			both_orders_single_summary: true,
			structured_mirror_synced: true,
		},
	};
}
