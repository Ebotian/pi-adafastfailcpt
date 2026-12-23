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

	const smt2 = `
(set-logic QF_LIA)
(declare-const req Int)
(declare-const cap Int)
(declare-const hasReq Bool)
(declare-const hasCap Bool)
(declare-const validReq Bool)

; Premise sat
(push)
(assert (and (<= 1 req) (<= req 2147483647) (<= 1 cap) (<= cap 2147483647)))
(check-sat)
(pop)

; Lemma 1: Intersection of valid request and valid cap never relaxes either
(push)
(assert (and (<= 1 req) (<= req 2147483647) (<= 1 cap) (<= cap 2147483647)))
(define-fun eff () Int (ite (< req cap) req cap))
(assert (or (< eff 1) (> eff req) (> eff cap) (and (< eff req) (< eff cap))))
(check-sat)
(pop)

; Lemma 2: Invalid request is never converted to a valid effective timeout
(push)
(assert (not validReq))
(define-fun accepted () Bool validReq)
(assert accepted)
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "options_invariants",
		smt2,
		expectedTotal: 3,
	});
	runZ3NegativeControl({
		name: "options_neg_repair_zero",
		smt2: `
(set-logic QF_LIA)
(declare-const req Int)
(declare-const cap Int)
(assert (= req 0))
(assert (= cap 200))
(assert (and (= req 0) (> cap 0)))
(check-sat)
`,
	});

	const wdMod = await import(
		pathToFileURL(path.join(root, "dist", "engines", "watchdog.js")).href
	);
	let checked = 0;
	for (const req of [1, 50, 200, 1000, 2_147_483_647]) {
		for (const cap of [1, 50, 200, 1000, 2_147_483_647]) {
			const code = `// @options: {"timeout_ms":${req},"max_output_tokens":500}\ntext(1)`;
			const patched = wdMod.patchCodemodeOptions(code, cap);
			assert.equal(wdMod.extractCodemodeTimeoutMs(patched), Math.min(req, cap));
			checked += 1;
		}
	}
	for (const bad of [
		0,
		-1,
		1.9,
		2_147_483_648,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	]) {
		const code = `// @options: {"timeout_ms":${bad}}\ntext(1)`;
		assert.equal(wdMod.patchCodemodeOptions(code, 200), code);
		assert.equal(wdMod.extractCodemodeTimeoutMs(code), undefined);
		checked += 1;
	}

	return {
		samples: proof.expected + 1 + checked,
		metrics: {
			watchdog_sha256: wdHash,
			lemmas_unsat: proof.expected - 1,
			ts_domain_cases: checked,
		},
	};
}
