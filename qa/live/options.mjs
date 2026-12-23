import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseCodemodeSource } from "@earendil-works/pi-codemode/source";

export async function run({ root }) {
	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	const { executeCodemode } = await import(
		pathToFileURL(
			path.join(
				root,
				"node_modules",
				"@earendil-works",
				"pi-coding-agent",
				"dist",
				"extensions",
				"codemode",
				"execute.js",
			),
		).href
	);

	const parse = (src) => {
		try {
			return { ok: true, ...parseCodemodeSource(src) };
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	};

	const invalidCases = [
		"",
		"   \n  ",
		'// @options: {"timeout_ms":0}\ntext(1)',
		'// @options: {"timeout_ms":-5}\ntext(1)',
		'// @options: {"timeout_ms":1.9}\ntext(1)',
		'// @options: {"timeout_ms":2147483648}\ntext(1)',
		'// @options: {"timeout_ms":"100"}\ntext(1)',
		'// @options: {"unknown":true}\ntext(1)',
		'// @options: {"max_output_tokens":-1}\ntext(1)',
		'// @options: {"max_output_tokens":1.5}\ntext(1)',
		"// @options: {broken\ntext(1)",
		"// @options: []\ntext(1)",
		"// @options: \ntext(1)",
		'// @options: {"timeout_ms":100}\n   ',
		'text(1)\n// @options: {"timeout_ms":100}',
	];

	let samples = 0;
	for (const src of invalidCases) {
		const before = parse(src);
		assert.equal(before.ok, false, `host unexpectedly accepted: ${src}`);
		const patched = wdMod.patchCodemodeOptions(src, 200);
		assert.equal(patched, src, `invalid input must remain untouched: ${src}`);
		const after = parse(patched);
		assert.equal(after.ok, false, `patched invalid input accepted: ${src}`);
		samples += 1;
	}

	// Ordinary comment without space after // must NOT block cap insertion.
	const noSpaceComment = "//@options: not options\ntext(1)";
	const patchedComment = wdMod.patchCodemodeOptions(noSpaceComment, 200);
	const parsedComment = parse(patchedComment);
	assert.equal(parsedComment.ok, true);
	assert.equal(parsedComment.options.timeoutMs, 200);
	assert.ok(parsedComment.code.includes("//@options: not options"));
	samples += 1;

	// Blank line 1, CRLF, shorter timeout, longer timeout, preserve max_output_tokens.
	const blankFirst = "\ntext(1)";
	const patchedBlank = wdMod.patchCodemodeOptions(blankFirst, 200);
	assert.equal(parse(patchedBlank).options.timeoutMs, 200);
	const crlf =
		'// @options: {"timeout_ms":10000,"max_output_tokens":777}\r\ntext(1)\r\n';
	const patchedCrlf = wdMod.patchCodemodeOptions(crlf, 200);
	const parsedCrlf = parse(patchedCrlf);
	assert.equal(parsedCrlf.ok, true);
	assert.equal(parsedCrlf.options.timeoutMs, 200);
	assert.equal(parsedCrlf.options.maxOutputTokens, 777);
	assert.ok(patchedCrlf.includes("\r\n"));
	const shorter = '// @options: {"timeout_ms":50}\ntext(1)';
	assert.equal(
		parse(wdMod.patchCodemodeOptions(shorter, 200)).options.timeoutMs,
		50,
	);
	samples += 3;

	// Invalid configured cap throws RangeError.
	for (const badCap of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
		assert.throws(
			() => wdMod.patchCodemodeOptions("text(1)", badCap),
			RangeError,
		);
		samples += 1;
	}

	// Real QuickJS execution enforces patched cap.
	const cappedScript = wdMod.patchCodemodeOptions(
		"for (let i = 0; i < 1e9; i++) {}",
		50,
	);
	const qjs = await executeCodemode("cm-opt", { code: cappedScript });
	assert.equal(qjs.isError, true);
	const body = qjs.content.map((b) => b.text).join("\n");
	assert.ok(
		body.includes("timed out"),
		`expected timeout in QuickJS output: ${body}`,
	);
	samples += 1;

	return {
		samples,
		metrics: {
			invalid_preserved: invalidCases.length,
			comment_capped: true,
			crlf_preserved: true,
			quickjs_cap_enforced: true,
		},
	};
}
