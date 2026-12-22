#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");

const EXPECTED_RULES: Readonly<
	Record<
		string,
		{ readonly rank: number; readonly allowedDeps: readonly string[] }
	>
> = {
	"src/core/config.ts": { rank: 0, allowedDeps: [] },
	"src/core/entropy.ts": { rank: 0, allowedDeps: [] },
	"src/core/spill.ts": { rank: 0, allowedDeps: [] },
	"src/estimators/telemetry.ts": {
		rank: 1,
		allowedDeps: ["src/core/config.ts"],
	},
	"src/estimators/hazard.ts": {
		rank: 1,
		allowedDeps: ["src/core/config.ts"],
	},
	"src/engines/admission.ts": {
		rank: 2,
		allowedDeps: [
			"src/core/config.ts",
			"src/core/entropy.ts",
			"src/core/spill.ts",
		],
	},
	"src/engines/epoch.ts": {
		rank: 2,
		allowedDeps: [
			"src/core/entropy.ts",
			"src/core/spill.ts",
			"src/estimators/telemetry.ts",
		],
	},
	"src/engines/watchdog.ts": {
		rank: 2,
		allowedDeps: ["src/core/spill.ts", "src/estimators/hazard.ts"],
	},
	"src/extensions/ctx_snr_plugin.ts": {
		rank: 3,
		allowedDeps: [
			"src/core/config.ts",
			"src/engines/admission.ts",
			"src/engines/epoch.ts",
		],
	},
	"src/extensions/fail_fast_plugin.ts": {
		rank: 3,
		allowedDeps: ["src/core/config.ts", "src/engines/watchdog.ts"],
	},
	"src/index.ts": {
		rank: 4,
		allowedDeps: [
			"src/core/config.ts",
			"src/core/entropy.ts",
			"src/core/spill.ts",
			"src/estimators/telemetry.ts",
			"src/estimators/hazard.ts",
			"src/engines/admission.ts",
			"src/engines/epoch.ts",
			"src/engines/watchdog.ts",
			"src/extensions/ctx_snr_plugin.ts",
			"src/extensions/fail_fast_plugin.ts",
		],
	},
};

const FORBIDDEN_PATTERNS: readonly {
	readonly label: string;
	readonly rx: RegExp;
}[] = [
	{ label: "personal home path", rx: /\/home\/[a-z0-9_-]+\//i },
	{ label: "Harbor container spill path", rx: /\/logs\/agent/ },
	{ label: "Harbor env var", rx: /\bHARBOR_[A-Z0-9_]+/ },
	{ label: "CTF flag keyword", rx: /\baliyunctf\b/i },
];

function walkFiles(dir: string, ext?: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			out.push(...walkFiles(full, ext));
		} else if (entry.isFile() && (!ext || entry.name.endsWith(ext))) {
			out.push(full);
		}
	}
	return out.sort();
}

function extractImports(
	filePath: string,
	src: string,
): {
	readonly staticDeps: string[];
	readonly dynamicRel: string[];
} {
	const dir = path.dirname(filePath);
	const staticDeps = new Set<string>();
	const dynamicRel: string[] = [];

	const staticRx =
		/\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g;
	for (const m of src.matchAll(staticRx)) {
		const spec = m[1];
		if (!spec) continue;
		const resolved = path
			.relative(ROOT, path.resolve(dir, spec))
			.replace(/\\/g, "/");
		staticDeps.add(resolved);
	}
	const dynRx = /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
	for (const m of src.matchAll(dynRx)) {
		if (m[1]) dynamicRel.push(m[1]);
	}
	return { staticDeps: [...staticDeps].sort(), dynamicRel };
}

function countCyclesKahn(
	nodes: readonly string[],
	edges: readonly (readonly [string, string])[],
): number {
	const indeg = new Map<string, number>();
	const adj = new Map<string, string[]>();
	for (const n of nodes) {
		indeg.set(n, 0);
		adj.set(n, []);
	}
	for (const [src, dst] of edges) {
		if (!adj.has(src) || !indeg.has(dst)) continue;
		adj.get(src)?.push(dst);
		indeg.set(dst, (indeg.get(dst) ?? 0) + 1);
	}
	const queue: string[] = [];
	for (const [n, d] of indeg.entries()) {
		if (d === 0) queue.push(n);
	}
	let visited = 0;
	while (queue.length > 0) {
		const cur = queue.shift();
		if (!cur) break;
		visited += 1;
		for (const nxt of adj.get(cur) ?? []) {
			const next = (indeg.get(nxt) ?? 0) - 1;
			indeg.set(nxt, next);
			if (next === 0) queue.push(nxt);
		}
	}
	return nodes.length - visited;
}

function main(): void {
	const errors: string[] = [];
	const srcFiles = walkFiles(SRC_DIR, ".ts").map((f) =>
		path.relative(ROOT, f).replace(/\\/g, "/"),
	);
	const expectedFiles = Object.keys(EXPECTED_RULES).sort();

	for (const f of srcFiles) {
		if (!(f in EXPECTED_RULES)) {
			errors.push(`Unexpected source file in src/: ${f}`);
		}
	}
	for (const f of expectedFiles) {
		if (!srcFiles.includes(f)) {
			errors.push(`Missing expected source file: ${f}`);
		}
	}

	const edges: Array<[string, string]> = [];
	let layerViolations = 0;
	let bunGlobals = 0;

	for (const rel of srcFiles) {
		const rule = EXPECTED_RULES[rel];
		if (!rule) continue;
		const full = path.join(ROOT, rel);
		const src = readFileSync(full, "utf8");

		if (/\bBun\.[A-Za-z_]/.test(src)) {
			bunGlobals += 1;
			errors.push(
				`Bun global detected in ${rel} (src/ must stay Node/jiti compatible)`,
			);
		}

		const { staticDeps, dynamicRel } = extractImports(full, src);
		if (dynamicRel.length > 0) {
			errors.push(
				`Forbidden dynamic relative import in ${rel}: ${dynamicRel.join(", ")}`,
			);
		}
		const allowedSet = new Set(rule.allowedDeps);
		for (const dep of staticDeps) {
			edges.push([rel, dep]);
			if (!allowedSet.has(dep)) {
				errors.push(`Disallowed import edge: ${rel} -> ${dep}`);
			}
			const dstRule = EXPECTED_RULES[dep];
			if (!dstRule || rule.rank === 0 || rule.rank <= dstRule.rank) {
				layerViolations += 1;
				errors.push(`Layer violation: ${rel} (L${rule.rank}) -> ${dep}`);
			}
		}
	}

	const dagCycles = countCyclesKahn(srcFiles, edges);
	if (dagCycles > 0) {
		errors.push(`Import DAG cycle detected (${dagCycles} node(s))`);
	}

	// Scan repository files for private host / Harbor / CTF leaks.
	let leaks = 0;
	const scanTargets = [
		...walkFiles(SRC_DIR, ".ts"),
		...walkFiles(path.join(ROOT, "tests"), ".ts"),
		path.join(ROOT, "package.json"),
		path.join(ROOT, "README.md"),
	];
	for (const full of scanTargets) {
		const rel = path.relative(ROOT, full).replace(/\\/g, "/");
		const text = readFileSync(full, "utf8");
		for (const pat of FORBIDDEN_PATTERNS) {
			if (pat.rx.test(text)) {
				leaks += 1;
				errors.push(`Forbidden ${pat.label} in ${rel}`);
			}
		}
	}

	const report = {
		dag_cycles: dagCycles,
		layer_violations: layerViolations,
		bun_globals_in_src: bunGlobals,
		privacy_or_harbor_leaks: leaks,
		files_checked: srcFiles.length,
		edges_checked: edges.length,
		errors,
	};
	console.log(JSON.stringify(report, null, 2));
	if (errors.length > 0) {
		process.exit(1);
	}
}

main();
