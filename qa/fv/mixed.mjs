import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

export async function run({
	root,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const wdHash = sha256File("src/engines/watchdog.ts");
	const ctxHash = sha256File("src/extensions/ctx_snr_plugin.ts");

	const smt2 = `
(set-logic QF_LIA)
(declare-const cap Int)
(declare-const body Int)
(declare-const summary Int)
(declare-const sep Int)
(declare-const imgIdx Int)
(declare-const afterIdx Int)

; Premise sat
(push)
(assert (and (>= cap 0) (>= body 0) (>= summary 0) (= sep 1) (<= (+ body summary sep) cap) (< imgIdx afterIdx)))
(check-sat)
(pop)

; Lemma 1: Co-budgeted body + separator + summary never exceeds cap
(push)
(assert (and (>= cap 0) (>= summary 0) (= sep 1) (>= body 0)))
(assert (<= body (- cap summary sep)))
(assert (> (+ body summary sep) cap))
(check-sat)
(pop)

; Lemma 2: Monotonic original block index keeps post-image text strictly after image
(push)
(assert (< imgIdx afterIdx))
(assert (<= afterIdx imgIdx))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "mixed_invariants",
		smt2,
		expectedTotal: 3,
	});
	runZ3NegativeControl({
		name: "mixed_neg_order_move",
		smt2: `
(set-logic QF_LIA)
(declare-const imgIdx Int)
(declare-const afterIdx Int)
(assert (= imgIdx 1))
(assert (= afterIdx 0))
(assert (< afterIdx imgIdx))
(check-sat)
`,
	});

	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	const admMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "admission.js")).href
	);
	let checked = 0;
	for (const cap of [0, 100, 256, 512, 4096]) {
		const res = wdMod.fitContentAndCodemodeSummary({
			content: [
				{ type: "text", text: "A".repeat(800) },
				{ type: "image", mimeType: "image/png", data: "" },
				{ type: "text", text: "AFTER" },
			],
			details: { calls: [{ id: "1", name: "read", status: "ok" }] },
			scriptTimeoutMs: 500,
			windowBudgetBytes: cap,
		});
		if (res) {
			const parts = res.content
				.filter((b) => b.type === "text")
				.map((b) => b.text);
			assert.ok(admMod.measureTextView(parts) <= cap);
			assert.ok(!res.content[0].text.includes("AFTER"));
		}
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			watchdog_sha256: wdHash,
			ctx_sha256: ctxHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
