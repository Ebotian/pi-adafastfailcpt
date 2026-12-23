import fs from "node:fs";
import path from "node:path";

const caseName = process.argv[2];
const root = process.env.QA_ROOT ?? process.cwd();
const resultPath = process.env.QA_RESULT_JSON;
const workDir = process.env.QA_WORK_DIR;
const manifestPath = process.env.QA_MANIFEST_PATH;

if (!caseName || !resultPath || !workDir || !manifestPath) {
	console.error("ERROR: missing QA runner environment");
	process.exit(2);
}

const modPath = path.join(root, "qa", "live", `${caseName}.mjs`);
if (!fs.existsSync(modPath)) {
	console.error(`ERROR: live case module not implemented: ${modPath}`);
	process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const mod = await import(modPath);
const result = await mod.run({ root, workDir, manifest, manifestPath });
if (!result || typeof result.samples !== "number" || result.samples <= 0) {
	throw new Error(`Live case ${caseName} returned invalid sample count`);
}
fs.writeFileSync(
	resultPath,
	JSON.stringify({
		ok: true,
		tier: "live",
		case: caseName,
		samples: result.samples,
		metrics: result.metrics ?? {},
	}),
	"utf8",
);
console.log(
	JSON.stringify({
		tier: "live",
		case: caseName,
		samples: result.samples,
		metrics: result.metrics ?? {},
	}),
);
