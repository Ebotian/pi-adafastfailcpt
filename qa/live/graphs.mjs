import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function copyTree(src, dst) {
	fs.mkdirSync(dst, { recursive: true });
	for (const e of fs.readdirSync(src, { withFileTypes: true })) {
		const s = path.join(src, e.name);
		const d = path.join(dst, e.name);
		if (e.isDirectory()) copyTree(s, d);
		else fs.copyFileSync(s, d);
	}
}

export async function run({ root, workDir }) {
	const checkScript = path.join(root, "scripts", "check_dag.ts");
	const runCheck = (targetRoot) =>
		spawnSync("bun", [checkScript, "--root", targetRoot], {
			cwd: root,
			encoding: "utf8",
		});

	// 1. Real repository MUST pass with 0 errors and <= 5s static runtime.
	const t0 = performance.now();
	const real = runCheck(root);
	const elapsedMs = performance.now() - t0;
	assert.equal(real.status, 0, `${real.stdout}\n${real.stderr}`);
	assert.ok(
		elapsedMs <= 5_000,
		`dual-graph check took ${elapsedMs}ms > 5000ms`,
	);
	const realReport = JSON.parse(real.stdout);
	assert.equal(realReport.dag_cycles, 0);
	assert.equal(realReport.fn_cycles.length, 0);
	assert.equal(realReport.unclassified_indirect.length, 0);

	// 2. Mutated temp-copy negative controls (10 cases).
	const makeClone = (name) => {
		const dir = path.join(workDir, name);
		copyTree(path.join(root, "src"), path.join(dir, "src"));
		return dir;
	};
	const cases = [];

	// (1) Module cycle
	{
		const d = makeClone("mod_cycle");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			'\nimport { computeGzRatio } from "./entropy.ts";\nexport const _cyc = computeGzRatio;\n',
		);
		fs.appendFileSync(
			path.join(d, "src/core/entropy.ts"),
			'\nimport { clampUnit } from "./config.ts";\nexport const _cyc2 = clampUnit;\n',
		);
		cases.push({ name: "module_cycle", dir: d, expect: /cycle/i });
	}
	// (2) Function cycle
	{
		const d = makeClone("fn_cycle");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			"\nfunction _fa(): void { _fb(); }\nfunction _fb(): void { _fa(); }\n",
		);
		cases.push({ name: "fn_cycle", dir: d, expect: /_fa/ });
	}
	// (3) Self-loop
	{
		const d = makeClone("self_loop");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			"\nfunction _self(n: number): number { return n > 0 ? _self(n - 1) : 0; }\n",
		);
		cases.push({ name: "self_loop", dir: d, expect: /_self/ });
	}
	// (4) Cycle + tail (verify tail node NOT reported as cycle member!)
	{
		const d = makeClone("cycle_tail");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			"\nfunction _c1(): void { _c2(); }\nfunction _c2(): void { _c1(); _tail(); }\nfunction _tail(): void {}\n",
		);
		cases.push({
			name: "cycle_tail",
			dir: d,
			assertFn: (res) => {
				assert.notEqual(res.status, 0);
				const rep = JSON.parse(res.stdout);
				const flat = rep.fn_cycles.flat();
				assert.ok(flat.some((x) => x.endsWith("::_c1")));
				assert.ok(flat.some((x) => x.endsWith("::_c2")));
				assert.ok(
					!flat.some((x) => x.endsWith("::_tail")),
					"tail leaked into SCC!",
				);
			},
		});
	}
	// (5) Same-layer dependency
	{
		const d = makeClone("same_layer");
		fs.appendFileSync(
			path.join(d, "src/estimators/telemetry.ts"),
			'\nimport { RING_CAPACITY } from "./hazard.ts";\nexport const _sl = RING_CAPACITY;\n',
		);
		cases.push({ name: "same_layer", dir: d, expect: /Layer violation/i });
	}
	// (6) Upward layer dependency
	{
		const d = makeClone("upward");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			'\nimport { initTelemetryState } from "../estimators/telemetry.ts";\nexport const _up = initTelemetryState;\n',
		);
		cases.push({ name: "upward", dir: d, expect: /Layer violation/i });
	}
	// (7) Dynamic relative import
	{
		const d = makeClone("dyn_import");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			'\nexport const _dyn = () => import("./entropy.ts");\n',
		);
		cases.push({ name: "dynamic_import", dir: d, expect: /dynamic relative/i });
	}
	// (8) Unresolved internal import
	{
		const d = makeClone("unresolved");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			'\nimport { x } from "./nonexistent.ts";\nexport const _u = x;\n',
		);
		cases.push({ name: "unresolved_import", dir: d, expect: /Unresolved/i });
	}
	// (9) Alias / re-export cycle
	{
		const d = makeClone("reexport_cycle");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			'\nexport { computeGzRatio as _aliasGz } from "./entropy.ts";\n',
		);
		fs.appendFileSync(
			path.join(d, "src/core/entropy.ts"),
			'\nexport { clampUnit as _aliasClamp } from "./config.ts";\n',
		);
		cases.push({ name: "reexport_cycle", dir: d, expect: /cycle/i });
	}
	// (10) Unclassified indirect call
	{
		const d = makeClone("unclassified_indirect");
		fs.appendFileSync(
			path.join(d, "src/core/config.ts"),
			"\nexport function _callCb(cb: () => void): void { cb(); }\n",
		);
		cases.push({
			name: "unclassified_indirect",
			dir: d,
			expect: /Unclassified indirect/i,
		});
	}

	for (const tc of cases) {
		const res = runCheck(tc.dir);
		if (tc.assertFn) {
			tc.assertFn(res);
		} else {
			assert.notEqual(res.status, 0, `${tc.name} unexpectedly passed`);
			assert.match(res.stdout, tc.expect, `${tc.name} output mismatch`);
		}
	}

	return {
		samples: 1 + cases.length,
		metrics: {
			real_elapsed_ms: Number(elapsedMs.toFixed(1)),
			import_edges: realReport.edges_checked,
			fn_nodes: realReport.fn_nodes_checked,
			fn_edges: realReport.fn_edges_checked,
			indirect_audited: realReport.indirect_count,
			negative_controls_passed: cases.length,
		},
	};
}
