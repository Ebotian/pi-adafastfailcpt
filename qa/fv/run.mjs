import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const caseName = process.argv[2];
const root = process.env.QA_ROOT ?? process.cwd();
const resultPath = process.env.QA_RESULT_JSON;
const workDir = process.env.QA_WORK_DIR;

if (!caseName || !resultPath || !workDir) {
	console.error("ERROR: missing QA runner environment");
	process.exit(2);
}

export function runZ3Check({ name, smt2, expectedSatCount, expectAllUnsat }) {
	const file = path.join(workDir, `${name}.smt2`);
	fs.writeFileSync(file, smt2, "utf8");
	const expected =
		expectedSatCount ?? (smt2.match(/^\(check-sat\)/gm)?.length || 0);
	if (expected <= 0) {
		throw new Error(`Z3 check ${name}: zero (check-sat) statements`);
	}
	const out = execFileSync("z3", ["-T:30", "-smt2", file], {
		encoding: "utf8",
		timeout: 35_000,
	});
	const lines = out
		.trim()
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length !== expected) {
		throw new Error(
			`Z3 check ${name}: expected ${expected} output lines, got ${lines.length}: ${out}`,
		);
	}
	for (const line of lines) {
		if (line === "unknown" || line === "timeout") {
			throw new Error(`Z3 check ${name}: solver returned ${line}`);
		}
		if (line !== "sat" && line !== "unsat") {
			throw new Error(`Z3 check ${name}: unexpected line '${line}'`);
		}
	}
	if (expectAllUnsat && lines.some((l) => l !== "unsat")) {
		throw new Error(
			`Z3 check ${name}: expected all unsat, got ${JSON.stringify(lines)}`,
		);
	}
	return { name, expected, lines };
}

export function runZ3ExpectFirstSatRestUnsat({ name, smt2, expectedTotal }) {
	const res = runZ3Check({
		name,
		smt2,
		expectedSatCount: expectedTotal,
		expectAllUnsat: false,
	});
	if (res.lines[0] !== "sat") {
		throw new Error(
			`Z3 check ${name}: premise satisfiability failed (got ${res.lines[0]})`,
		);
	}
	for (let i = 1; i < res.lines.length; i += 1) {
		if (res.lines[i] !== "unsat") {
			throw new Error(
				`Z3 check ${name}: lemma #${i} failed (expected unsat, got ${res.lines[i]})`,
			);
		}
	}
	return res;
}

export function runZ3NegativeControl({ name, smt2 }) {
	const res = runZ3Check({
		name,
		smt2,
		expectedSatCount: 1,
		expectAllUnsat: false,
	});
	if (res.lines[0] !== "sat") {
		throw new Error(
			`Z3 negative control ${name}: expected sat counterexample, got ${res.lines[0]}`,
		);
	}
	return res;
}

export function sha256File(relPath) {
	const full = path.join(root, relPath);
	const buf = fs.readFileSync(full);
	return crypto.createHash("sha256").update(buf).digest("hex");
}

const modPath = path.join(root, "qa", "fv", `${caseName}.mjs`);
if (!fs.existsSync(modPath)) {
	console.error(`ERROR: FV case module not implemented: ${modPath}`);
	process.exit(2);
}

const mod = await import(modPath);
const helpers = {
	root,
	workDir,
	runZ3Check,
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
};

const result = await mod.run(helpers);
if (!result || typeof result.samples !== "number" || result.samples <= 0) {
	throw new Error(`FV case ${caseName} returned invalid sample count`);
}
fs.writeFileSync(
	resultPath,
	JSON.stringify({
		ok: true,
		tier: "fv",
		case: caseName,
		samples: result.samples,
		metrics: result.metrics ?? {},
	}),
	"utf8",
);
console.log(
	JSON.stringify({
		tier: "fv",
		case: caseName,
		samples: result.samples,
		metrics: result.metrics ?? {},
	}),
);
