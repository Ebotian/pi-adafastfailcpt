// Run from repository root. Compare signatures by declaration identity, not spelling.

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const files = ts.sys.readDirectory("src", [".ts"]);
const opts = {
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	allowImportingTsExtensions: true,
	target: ts.ScriptTarget.ESNext,
};
const prog = ts.createProgram(files, opts),
	check = prog.getTypeChecker();
const nodes = new Map(),
	mods = new Map(),
	edges = new Map(),
	externals = new Set(),
	unresolved = new Set();
const rel = (f) => path.relative(process.cwd(), f);
for (const f of files) {
	const src = prog.getSourceFile(f);
	const mod = rel(f);
	mods.set(mod, new Set());
	function walk(n, outer = "") {
		if (
			(ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
			n.moduleSpecifier
		) {
			const name = n.moduleSpecifier.text;
			if (name.startsWith(".")) {
				const resolved = ts.resolveModuleName(
					name,
					f,
					opts,
					ts.sys,
				).resolvedModule;
				if (!resolved) throw new Error(name);
				mods.get(mod).add(rel(resolved.resolvedFileName));
			} else externals.add(name);
		}
		if (
			ts.isCallExpression(n) &&
			n.expression.kind === ts.SyntaxKind.ImportKeyword
		)
			externals.add(n.getText());
		if (ts.isFunctionLike(n) && n.body) {
			let name = n.name?.getText();
			if (
				!name &&
				(ts.isVariableDeclaration(n.parent) ||
					ts.isPropertyAssignment(n.parent))
			)
				name = n.parent.name.getText();
			if (name && ts.isPropertyAssignment(n.parent)) {
				const x = n.parent.parent.parent;
				if (ts.isCallExpression(x)) name = `${x.expression.getText()}.${name}`;
				else if (ts.isReturnStatement(x)) name = `return.${name}`;
			}
			if (name) {
				outer = outer ? `${outer}.${name}` : name;
				const key = `${mod}::${outer}`;
				if (edges.has(key)) throw new Error(`duplicate ${key}`);
				nodes.set(n, key);
				edges.set(key, new Set());
			}
		}
		ts.forEachChild(n, (c) => walk(c, outer));
	}
	walk(src);
}
for (const f of files) {
	function visit(n, from) {
		const owner = nodes.get(n) ?? from;
		if (owner && ts.isCallExpression(n)) {
			const decl = check.getResolvedSignature(n)?.declaration;
			if (nodes.has(decl)) edges.get(owner).add(nodes.get(decl));
			else if (decl && mods.has(rel(decl.getSourceFile().fileName))) {
				const expr = n.expression.getText();
				const ring =
					/^(?:captureRing|tailRing)\.(push|toBuffer|capturedBytes|totalBytes)$/.exec(
						expr,
					);
				const target = ring
					? `createRollingTailBuffer.return.${ring[1]}`
					: expr === "guard.patchScript"
						? "guardCodemodeCall.return.patchScript"
						: null;
				if (
					target &&
					nodes.size &&
					edges.has(`src/engines/watchdog.ts::${target}`)
				)
					edges.get(owner).add(`src/engines/watchdog.ts::${target}`);
				else if (ring && edges.has(`src/engines/process.ts::${target}`))
					edges.get(owner).add(`src/engines/process.ts::${target}`);
				else unresolved.add(`${owner} -> ${expr}`);
			}
		}
		ts.forEachChild(n, (c) => visit(c, owner));
	}
	visit(prog.getSourceFile(f));
}
function scc(g) {
	const rev = new Map([...g.keys()].map((k) => [k, []]));
	for (const [k, row] of g) for (const v of row) rev.get(v).push(k);
	const order = [],
		seen = new Set(),
		cycles = [];
	function dfs(k, gr, out) {
		if (seen.has(k)) return;
		seen.add(k);
		for (const v of gr.get(k)) dfs(v, gr, out);
		out.push(k);
	}
	for (const k of g.keys()) dfs(k, g, order);
	seen.clear();
	for (const k of order.reverse()) {
		const group = [];
		dfs(k, rev, group);
		if (group.length > 1 || g.get(k).has(k)) cycles.push(group);
	}
	return {
		nodes: g.size,
		edges: [...g.values()].reduce((s, a) => s + a.size, 0),
		cycles,
	};
}
const rows = [...mods].map(([p, d]) => ({
	path: p,
	deps: [...d].sort(),
	fns: [...edges]
		.filter(([k]) => k.startsWith(`${p}::`))
		.map(([k, ds]) => ({ name: k.split("::")[1], deps: [...ds].sort() })),
}));
console.log(
	JSON.stringify(
		{
			imports: scc(mods),
			calls: scc(edges),
			external: [...externals],
			indirect: [...unresolved],
			modules: rows,
		},
		null,
		2,
	),
);
if (process.argv[2]) {
	const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
	const ids = new Map(spec.map((m) => [m.id, m.path]));
	const norm = (p, ds) =>
		ds
			.map((d) => {
				const [mod, fn] = d.split("::");
				return fn ? `${ids.get(mod)}::${fn}` : `${p}::${mod}`;
			})
			.sort();
	const want = spec.map((m) => ({
		path: m.path,
		deps: m.deps.map((d) => ids.get(d)).sort(),
		fns: m.fns.map((f) => ({ name: f.name, deps: norm(m.path, f.deps) })),
	}));
	function serialize(rows) {
		return rows
			.flatMap((m) => [
				JSON.stringify([m.path, m.deps]),
				...m.fns.map((f) => JSON.stringify([m.path, f.name, f.deps])),
			])
			.sort();
	}
	const actual = new Set(serialize(rows)),
		target = new Set(serialize(want));
	for (const [label, a, b] of [
		["actual", actual, target],
		["target", target, actual],
	])
		for (const s of a)
			if (!b.has(s)) {
				console.error(label, s);
				process.exitCode = 1;
			}
}
if (scc(mods).cycles.length || scc(edges).cycles.length) process.exitCode = 1;
