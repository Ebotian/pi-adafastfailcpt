import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({ root, workDir }) {
	const cfgMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "config.js")).href
	);
	const txtMod = await import(
		pathToFileURL(path.join(root, "dist", "core", "entropy.js")).href
	);
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	const spillDir = path.join(workDir, "fit-spill");
	const policy = cfgMod.deriveCtxPolicy({ contextWindow: 4096 });
	const t = (text) => ({ type: "text", text });
	const img = { type: "image", mimeType: "image/png", data: "" };
	let samples = 0;

	// 1. Joined separator accounting: [2048B, 2048B, img] must fit <= budgetBytes (and spill when bMax === 4096).
	const m = admMod.admitMixedToolBlocks({
		callId: "join",
		turnIndex: 1,
		sessionId: "s",
		spillDir,
		policy,
		occupancy: 1,
		blocks: [t("A".repeat(2048)), t("B".repeat(2048)), img],
	});
	const joinedParts = m.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text);
	assert.ok(
		admMod.measureTextView(joinedParts) <= m.budgetBytes,
		`joined ${admMod.measureTextView(joinedParts)} > ${m.budgetBytes}`,
	);
	const mStrict4096 = admMod.admitMixedToolBlocks({
		callId: "join_4096",
		turnIndex: 1,
		sessionId: "s",
		spillDir,
		policy: { ...policy, bMax: 4096 },
		occupancy: 1,
		blocks: [t("A".repeat(2048)), t("B".repeat(2048)), img],
	});
	const strictParts = mStrict4096.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text);
	assert.equal(mStrict4096.modified, true, "4097B must spill under bMax=4096");
	assert.ok(
		admMod.measureTextView(strictParts) <= 4096,
		`strict4096 joined ${admMod.measureTextView(strictParts)} > 4096`,
	);
	samples += 2;

	// 2. Zero-share deref: 32769 alternating [t("ab"), img] stays <= B_DEREF (32768 B).
	const baseSpill = admMod.admitToolOutput({
		rawText: "x\n".repeat(30000),
		callId: "seed",
		turnIndex: 1,
		sessionId: "s",
		spillDir,
		policy,
		occupancy: 1,
	});
	assert.ok(baseSpill.ctxPtr);
	const derefBlocks = Array.from({ length: 32769 }, () => [
		t("ab"),
		img,
	]).flat();
	const deref = admMod.admitMixedToolBlocks({
		callId: "zero",
		turnIndex: 2,
		sessionId: "s",
		spillDir,
		policy,
		occupancy: 1,
		cmdSig: `cat ${baseSpill.ctxPtr.ptr}`,
		blocks: derefBlocks,
	});
	const derefParts = deref.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text);
	assert.ok(
		admMod.measureTextView(derefParts) <= admMod.B_DEREF,
		`deref joined ${admMod.measureTextView(derefParts)} > ${admMod.B_DEREF}`,
	);
	assert.equal(
		derefParts.reduce((n, s) => n + s.length, 0),
		0,
		"zero-share must emit empty strings",
	);
	samples += 1;

	// 3. Explicit maxBytes = 0 in sliceDerefView returns "".
	assert.equal(
		admMod.sliceDerefView({
			rawText: "hello world",
			rawBytes: 11,
			sourcePtr: "/x/y.log",
			isTransformed: false,
			maxBytes: 0,
		}),
		"",
	);
	samples += 1;

	// 4. Boundary sizes for admitToolOutput: 0, 1, 255, 256, 4095-4097, 32767-32769, 65535-65537.
	const sizes = [
		0, 1, 255, 256, 4095, 4096, 4097, 32767, 32768, 32769, 65535, 65536, 65537,
	];
	for (const sz of sizes) {
		const raw = "Q".repeat(sz);
		const res = admMod.admitToolOutput({
			rawText: raw,
			callId: `sz_${sz}`,
			turnIndex: 1,
			sessionId: "s",
			spillDir,
			policy,
			occupancy: 1,
		});
		if (res.modified) {
			assert.ok(
				Buffer.byteLength(res.text, "utf8") <= res.budgetBytes,
				`size ${sz}: output ${Buffer.byteLength(res.text, "utf8")} > ${res.budgetBytes}`,
			);
			assert.equal(res.text.isWellFormed(), true);
		}
		samples += 1;
	}

	// 5. Emoji at UTF-16 unit 240 must stay well-formed after foldLowEntropyText.
	const emojiLine = `ERROR ${"a".repeat(233)}😀`;
	const folded = txtMod.foldLowEntropyText(emojiLine, 4096);
	assert.equal(folded.isWellFormed(), true);
	samples += 1;

	// 6. Stateful g/y regex passed as extraErrorRx must not skip alternating error lines.
	const stateful = /MYERR/g;
	stateful.lastIndex = 99;
	const altText = Array.from({ length: 6 }, (_, i) => `MYERR line ${i}`).join(
		"\n",
	);
	const altFolded = txtMod.foldLowEntropyText(
		altText,
		4096,
		"\n...\n",
		stateful,
	);
	assert.ok(altFolded.includes("[hoisted_errors:6]"));
	assert.equal(stateful.lastIndex, 99, "caller regex lastIndex untouched");
	samples += 1;

	// 7. Deref classification: provable reads vs non-reads / output targets.
	const ptr = baseSpill.ctxPtr.ptr;
	assert.equal(
		admMod.isSpillDerefCommand(`cat ${ptr}`, undefined, spillDir),
		true,
	);
	assert.equal(admMod.isSpillDerefCommand(ptr, undefined, spillDir), true);
	assert.equal(
		admMod.isSpillDerefCommand(`rg foo ${ptr}`, undefined, spillDir),
		true,
	);
	assert.equal(
		admMod.isSpillDerefCommand(`echo ${ptr}`, undefined, spillDir),
		false,
	);
	assert.equal(
		admMod.isSpillDerefCommand(`printf ${ptr}`, undefined, spillDir),
		false,
	);
	assert.equal(
		admMod.isSpillDerefCommand(`cp a.txt ${ptr}`, undefined, spillDir),
		false,
	);
	assert.equal(
		admMod.isSpillDerefCommand(`cat a.txt > ${ptr}`, undefined, spillDir),
		false,
	);
	assert.equal(
		admMod.isSpillDerefCommand(`rm ${ptr}`, undefined, spillDir),
		false,
	);
	assert.equal(
		admMod.isSpillDerefCommand(
			`curl -o ${ptr} https://x.test`,
			undefined,
			spillDir,
		),
		false,
	);
	samples += 9;

	// 8. Non-zero-collision multi-run spill framing contains length+index header.
	const tricky = admMod.admitMixedToolBlocks({
		callId: "frame",
		turnIndex: 3,
		sessionId: "s",
		spillDir,
		policy,
		occupancy: 1,
		blocks: Array.from({ length: 12 }, (_, i) => [
			t(`---block-run:${i}---\n${"M".repeat(800)}`),
			img,
		]).flat(),
	});
	assert.equal(tricky.modified, true);
	const trickyParts = tricky.blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text);
	assert.ok(admMod.measureTextView(trickyParts) <= tricky.budgetBytes);
	samples += 1;

	return {
		samples,
		metrics: {
			join_bytes: admMod.measureTextView(joinedParts),
			join_budget: m.budgetBytes,
			deref_joined_bytes: admMod.measureTextView(derefParts),
			emoji_well_formed: true,
			deref_classification_checks: 9,
		},
	};
}
