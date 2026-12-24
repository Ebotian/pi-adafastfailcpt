#!/usr/bin/env bun
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);

const rootFlagIdx = process.argv.indexOf("--root");
const ROOT =
	rootFlagIdx >= 0 && process.argv[rootFlagIdx + 1]
		? path.resolve(process.argv[rootFlagIdx + 1] ?? DEFAULT_ROOT)
		: DEFAULT_ROOT;
const SRC_DIR = path.join(ROOT, "src");

const EXPECTED_RULES: Readonly<
	Record<
		string,
		{ readonly rank: number; readonly allowedDeps: readonly string[] }
	>
> = {
	"src/core/config.ts": { rank: 0, allowedDeps: [] },
	"src/core/entropy.ts": { rank: 0, allowedDeps: [] },
	"src/core/hint.ts": { rank: 0, allowedDeps: [] },
	"src/core/spill.ts": { rank: 0, allowedDeps: [] },
	"src/estimators/incident.ts": {
		rank: 1,
		allowedDeps: ["src/core/hint.ts"],
	},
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
			"src/estimators/incident.ts",
			"src/estimators/telemetry.ts",
		],
	},
	"src/engines/process.ts": {
		rank: 2,
		allowedDeps: ["src/core/spill.ts", "src/estimators/hazard.ts"],
	},
	"src/engines/watchdog.ts": {
		rank: 3,
		allowedDeps: [
			"src/core/entropy.ts",
			"src/core/spill.ts",
			"src/engines/admission.ts",
			"src/engines/process.ts",
		],
	},
	"src/extensions/ctx_snr_plugin.ts": {
		rank: 4,
		allowedDeps: [
			"src/core/config.ts",
			"src/engines/admission.ts",
			"src/engines/epoch.ts",
		],
	},
	"src/extensions/fail_fast_plugin.ts": {
		rank: 4,
		allowedDeps: [
			"src/core/config.ts",
			"src/engines/process.ts",
			"src/engines/watchdog.ts",
		],
	},
	"src/index.ts": {
		rank: 5,
		allowedDeps: [
			"src/engines/epoch.ts",
			"src/engines/watchdog.ts",
			"src/extensions/ctx_snr_plugin.ts",
			"src/extensions/fail_fast_plugin.ts",
		],
	},
};

type IndirectKind = "internal_binding" | "host_callback" | "external_module";

const INDIRECT_CALL_REGISTRY: Readonly<
	Record<string, { readonly kind: IndirectKind; readonly target?: string }>
> = {
	"src/engines/process.ts::stepWatchdogTick -> ctx.onPhaseChange": {
		kind: "host_callback",
	},
	"src/engines/process.ts::wrapBashOperations.return.exec -> baseOps.exec": {
		kind: "external_module",
	},
	"src/engines/process.ts::wrapBashOperations.return.exec -> nowFn": {
		kind: "host_callback",
	},
	"src/engines/process.ts::wrapBashOperations.return.exec -> opts.getConfig": {
		kind: "internal_binding",
		target:
			"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.getConfig",
	},
	"src/engines/process.ts::wrapBashOperations.return.exec -> opts.getSessionId":
		{
			kind: "internal_binding",
			target:
				"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.getSessionId",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec -> opts.onLiveness": {
		kind: "internal_binding",
		target:
			"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.onLiveness",
	},
	"src/engines/process.ts::wrapBashOperations.return.exec.emitReceipt -> execOptions.onData":
		{
			kind: "host_callback",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.emitReceipt -> nowFn":
		{
			kind: "host_callback",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.emitReceipt -> opts.getTurnIndex":
		{
			kind: "internal_binding",
			target:
				"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.getTurnIndex",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.evaluateAndAct -> nowFn":
		{
			kind: "host_callback",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.evaluateAndAct.stepWatchdogTick.onPhaseChange -> opts.onLiveness":
		{
			kind: "internal_binding",
			target:
				"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.onLiveness",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.wrappedOnData -> execOptions.onData":
		{
			kind: "host_callback",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.wrappedOnData -> nowFn":
		{
			kind: "host_callback",
		},
	"src/engines/process.ts::wrapBashOperations.return.exec.wrappedOnData -> opts.onLiveness":
		{
			kind: "internal_binding",
			target:
				"src/extensions/fail_fast_plugin.ts::failFastPlugin.wrapBashOperations.onLiveness",
		},
	"src/extensions/ctx_snr_plugin.ts::ctxSnrPlugin -> ctx?.getContextUsage": {
		kind: "host_callback",
	},
	"src/extensions/ctx_snr_plugin.ts::ctxSnrPlugin -> ctx?.sessionManager?.getBranch":
		{
			kind: "host_callback",
		},
	"src/extensions/ctx_snr_plugin.ts::ctxSnrPlugin -> pi.on": {
		kind: "host_callback",
	},
	"src/extensions/ctx_snr_plugin.ts::ctxSnrPlugin.buildConfig -> pi.getFlag": {
		kind: "host_callback",
	},
	"src/extensions/ctx_snr_plugin.ts::ctxSnrPlugin.persistState -> pi.appendEntry":
		{
			kind: "host_callback",
		},
	"src/extensions/ctx_snr_plugin.ts::handleToolResult -> ctx?.getContextUsage":
		{
			kind: "host_callback",
		},
	"src/extensions/ctx_snr_plugin.ts::registerCtxFlags -> pi.registerFlag": {
		kind: "host_callback",
	},
	"src/extensions/ctx_snr_plugin.ts::resolveSessionId -> ctx?.sessionManager?.getSessionId":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::emitLivenessNotice -> ctx.ui.setStatus":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin -> pi.appendEntry": {
		kind: "host_callback",
	},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin -> pi.on": {
		kind: "host_callback",
	},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin -> pi.registerTool": {
		kind: "host_callback",
	},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin -> piExports.createBashToolDefinition":
		{
			kind: "external_module",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin.exec -> getBaseOps().exec":
		{
			kind: "external_module",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin.getBaseOps -> piExports.createLocalBashOperations":
		{
			kind: "external_module",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin.readConfig -> pi.getFlag":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin.readShellSettings -> pi.getSettings":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::failFastPlugin.updateSessionId -> ctx?.sessionManager?.getSessionId":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::handleCodemodeHooks -> ctx?.getContextUsage":
		{
			kind: "host_callback",
		},
	"src/extensions/fail_fast_plugin.ts::handleCodemodeHooks -> getConfig": {
		kind: "internal_binding",
		target: "src/extensions/fail_fast_plugin.ts::failFastPlugin.readConfig",
	},
	"src/extensions/fail_fast_plugin.ts::handleCodemodeHooks -> getContextMeta": {
		kind: "host_callback",
	},
	"src/extensions/fail_fast_plugin.ts::handleCodemodeHooks -> pi.on": {
		kind: "host_callback",
	},
	"src/extensions/fail_fast_plugin.ts::registerFailFastFlags -> pi.registerFlag":
		{
			kind: "host_callback",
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
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === ".git") continue;
				out.push(...walkFiles(full, ext));
			} else if (entry.isFile() && (!ext || entry.name.endsWith(ext))) {
				out.push(full);
			}
		}
	} catch {
		return [];
	}
	return out.sort();
}

function kosarajuScc(graph: Map<string, Set<string>>): {
	readonly nodes: number;
	readonly edges: number;
	readonly cycles: string[][];
} {
	const rev = new Map<string, string[]>();
	for (const k of graph.keys()) rev.set(k, []);
	for (const [k, row] of graph) {
		for (const v of row) {
			if (!rev.has(v)) rev.set(v, []);
			rev.get(v)?.push(k);
		}
	}
	const order: string[] = [];
	const seen = new Set<string>();
	const dfsFwd = (k: string): void => {
		if (seen.has(k)) return;
		seen.add(k);
		for (const v of graph.get(k) ?? []) dfsFwd(v);
		order.push(k);
	};
	for (const k of graph.keys()) dfsFwd(k);
	seen.clear();
	const cycles: string[][] = [];
	const dfsRev = (k: string, group: string[]): void => {
		if (seen.has(k)) return;
		seen.add(k);
		group.push(k);
		for (const v of rev.get(k) ?? []) dfsRev(v, group);
	};
	for (let i = order.length - 1; i >= 0; i -= 1) {
		const k = order[i];
		if (!k || seen.has(k)) continue;
		const group: string[] = [];
		dfsRev(k, group);
		if (group.length > 1 || (graph.get(k)?.has(k) ?? false)) {
			cycles.push(group.sort());
		}
	}
	let edgeCount = 0;
	for (const s of graph.values()) edgeCount += s.size;
	return { nodes: graph.size, edges: edgeCount, cycles };
}

function main(): void {
	const errors: string[] = [];
	const srcFiles = walkFiles(SRC_DIR, ".ts");
	const relSrcFiles = srcFiles.map((f) =>
		path.relative(ROOT, f).replace(/\\/g, "/"),
	);
	const expectedFiles = Object.keys(EXPECTED_RULES).sort();

	for (const f of relSrcFiles) {
		if (!(f in EXPECTED_RULES)) {
			errors.push(`Unexpected source file in src/: ${f}`);
		}
	}
	for (const f of expectedFiles) {
		if (!relSrcFiles.includes(f)) {
			errors.push(`Missing expected source file: ${f}`);
		}
	}

	const compilerOpts: ts.CompilerOptions = {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		allowImportingTsExtensions: true,
		target: ts.ScriptTarget.ESNext,
	};
	const prog = ts.createProgram(srcFiles, compilerOpts);
	const checker = prog.getTypeChecker();

	const modGraph = new Map<string, Set<string>>();
	const fnNodes = new Map<ts.Node, string>();
	const fnGraph = new Map<string, Set<string>>();
	const indirectEdges: string[] = [];
	const relPath = (f: string): string =>
		path.relative(ROOT, f).replace(/\\/g, "/");

	let layerViolations = 0;
	let bunGlobals = 0;

	for (const full of srcFiles) {
		const mod = relPath(full);
		const srcText = readFileSync(full, "utf8");
		if (/\bBun\.[A-Za-z_]/.test(srcText)) {
			bunGlobals += 1;
			errors.push(
				`Bun global detected in ${mod} (src/ must stay Node/jiti compatible)`,
			);
		}
		modGraph.set(mod, new Set());
		const sf = prog.getSourceFile(full);
		if (!sf) {
			errors.push(`TypeScript failed to parse ${mod}`);
			continue;
		}
		const walk = (node: ts.Node, outer = ""): void => {
			if (
				(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
				node.moduleSpecifier &&
				ts.isStringLiteral(node.moduleSpecifier)
			) {
				const spec = node.moduleSpecifier.text;
				if (spec.startsWith(".")) {
					const resolved = ts.resolveModuleName(
						spec,
						full,
						compilerOpts,
						ts.sys,
					).resolvedModule;
					if (!resolved) {
						errors.push(`Unresolved internal import in ${mod}: ${spec}`);
					} else {
						const dst = relPath(resolved.resolvedFileName);
						modGraph.get(mod)?.add(dst);
						const rule = EXPECTED_RULES[mod];
						const dstRule = EXPECTED_RULES[dst];
						if (rule) {
							if (!rule.allowedDeps.includes(dst)) {
								errors.push(`Disallowed import edge: ${mod} -> ${dst}`);
							}
							if (!dstRule || rule.rank === 0 || rule.rank <= dstRule.rank) {
								layerViolations += 1;
								errors.push(
									`Layer violation: ${mod} (L${rule.rank}) -> ${dst}`,
								);
							}
						}
					}
				}
			}
			if (
				ts.isCallExpression(node) &&
				node.expression.kind === ts.SyntaxKind.ImportKeyword
			) {
				const arg = node.arguments[0];
				if (arg && ts.isStringLiteral(arg) && arg.text.startsWith(".")) {
					errors.push(
						`Forbidden dynamic relative import in ${mod}: ${arg.text}`,
					);
				}
			}
			if (ts.isFunctionLike(node) && "body" in node && node.body) {
				let name = node.name?.getText(sf);
				if (
					!name &&
					(ts.isVariableDeclaration(node.parent) ||
						ts.isPropertyAssignment(node.parent))
				) {
					name = node.parent.name.getText(sf);
				}
				if (name && ts.isPropertyAssignment(node.parent)) {
					const x = node.parent.parent.parent;
					if (ts.isCallExpression(x)) {
						name = `${x.expression.getText(sf)}.${name}`;
					} else if (ts.isReturnStatement(x)) {
						name = `return.${name}`;
					}
				}
				if (name) {
					const nextOuter = outer ? `${outer}.${name}` : name;
					const key = `${mod}::${nextOuter}`;
					if (fnGraph.has(key)) {
						errors.push(`Duplicate function name in module: ${key}`);
					} else {
						fnNodes.set(node, key);
						fnGraph.set(key, new Set());
					}
					ts.forEachChild(node, (child) => walk(child, nextOuter));
					return;
				}
			}
			ts.forEachChild(node, (child) => walk(child, outer));
		};
		walk(sf);
	}

	for (const full of srcFiles) {
		const sf = prog.getSourceFile(full);
		if (!sf) continue;
		const visit = (node: ts.Node, from = ""): void => {
			const owner = fnNodes.get(node) ?? from;
			if (owner && ts.isCallExpression(node)) {
				const decl = checker.getResolvedSignature(node)?.declaration;
				if (decl && fnNodes.has(decl)) {
					const dst = fnNodes.get(decl);
					if (dst) fnGraph.get(owner)?.add(dst);
				} else if (
					decl &&
					modGraph.has(relPath(decl.getSourceFile().fileName))
				) {
					const expr = node.expression.getText(sf);
					const ring =
						/^(?:captureRing|tailRing)\.(push|toBuffer|capturedBytes|totalBytes)$/.exec(
							expr,
						);
					const target = ring
						? `createRollingTailBuffer.return.${ring[1]}`
						: expr === "guard.patchScript"
							? "guardCodemodeCall.return.patchScript"
							: null;
					if (target && fnGraph.has(`src/engines/watchdog.ts::${target}`)) {
						fnGraph.get(owner)?.add(`src/engines/watchdog.ts::${target}`);
					} else if (ring && fnGraph.has(`src/engines/process.ts::${target}`)) {
						fnGraph.get(owner)?.add(`src/engines/process.ts::${target}`);
					} else {
						indirectEdges.push(`${owner} -> ${expr}`);
					}
				}
			}
			ts.forEachChild(node, (child) => visit(child, owner));
		};
		visit(sf);
	}

	// Verify every indirect call expression against the audited registry, and fold
	// internal_binding edges into an augmented call graph for cycle detection.
	const uniqueIndirect = [...new Set(indirectEdges)].sort();
	const unclassifiedIndirect: string[] = [];
	const augmentedFnGraph = new Map<string, Set<string>>();
	for (const [k, s] of fnGraph) augmentedFnGraph.set(k, new Set(s));
	for (const edge of uniqueIndirect) {
		const meta = INDIRECT_CALL_REGISTRY[edge];
		if (!meta) {
			unclassifiedIndirect.push(edge);
			errors.push(`Unclassified indirect call edge: ${edge}`);
		} else if (meta.kind === "internal_binding" && meta.target) {
			const [from] = edge.split(" -> ");
			if (
				from &&
				augmentedFnGraph.has(from) &&
				augmentedFnGraph.has(meta.target)
			) {
				augmentedFnGraph.get(from)?.add(meta.target);
			}
		}
	}

	const importScc = kosarajuScc(modGraph);
	const fnScc = kosarajuScc(fnGraph);
	const augFnScc = kosarajuScc(augmentedFnGraph);

	if (importScc.cycles.length > 0) {
		errors.push(
			`Module import cycle SCC(s): ${JSON.stringify(importScc.cycles)}`,
		);
	}
	if (fnScc.cycles.length > 0) {
		errors.push(`Function call cycle SCC(s): ${JSON.stringify(fnScc.cycles)}`);
	}
	if (augFnScc.cycles.length > 0) {
		errors.push(
			`Augmented indirect-call cycle SCC(s): ${JSON.stringify(augFnScc.cycles)}`,
		);
	}

	// Scan repository files for private host / Harbor / CTF leaks.
	let leaks = 0;
	const scanTargets = [
		...walkFiles(SRC_DIR, ".ts"),
		...walkFiles(path.join(ROOT, "tests"), ".ts"),
		...(ROOT === DEFAULT_ROOT
			? [path.join(ROOT, "package.json"), path.join(ROOT, "README.md")]
			: []),
	];
	for (const full of scanTargets) {
		const rel = path.relative(ROOT, full).replace(/\\/g, "/");
		try {
			const text = readFileSync(full, "utf8");
			for (const pat of FORBIDDEN_PATTERNS) {
				if (pat.rx.test(text)) {
					leaks += 1;
					errors.push(`Forbidden ${pat.label} in ${rel}`);
				}
			}
		} catch {
			// Ignore missing optional scan targets in mutated test copies.
		}
	}

	const report = {
		dag_cycles: importScc.cycles.length,
		import_cycles: importScc.cycles,
		fn_cycles: fnScc.cycles,
		augmented_fn_cycles: augFnScc.cycles,
		layer_violations: layerViolations,
		unclassified_indirect: unclassifiedIndirect,
		indirect_count: uniqueIndirect.length,
		bun_globals_in_src: bunGlobals,
		privacy_or_harbor_leaks: leaks,
		files_checked: relSrcFiles.length,
		edges_checked: importScc.edges,
		fn_nodes_checked: fnScc.nodes,
		fn_edges_checked: fnScc.edges,
		errors,
	};
	console.log(JSON.stringify(report, null, 2));
	if (errors.length > 0) {
		process.exit(1);
	}
}

main();
