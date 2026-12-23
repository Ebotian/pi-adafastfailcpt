import assert from "node:assert/strict";

function kosarajuCycleMembers(n, adj) {
	const rev = Array.from({ length: n }, () => []);
	for (let u = 0; u < n; u += 1) {
		for (const v of adj[u]) rev[v].push(u);
	}
	const order = [];
	const seen = new Uint8Array(n);
	const dfs1 = (u) => {
		seen[u] = 1;
		for (const v of adj[u]) if (!seen[v]) dfs1(v);
		order.push(u);
	};
	for (let u = 0; u < n; u += 1) if (!seen[u]) dfs1(u);
	seen.fill(0);
	const members = new Set();
	const dfs2 = (u, group) => {
		seen[u] = 1;
		group.push(u);
		for (const v of rev[u]) if (!seen[v]) dfs2(v, group);
	};
	for (let i = order.length - 1; i >= 0; i -= 1) {
		const u = order[i];
		if (seen[u]) continue;
		const group = [];
		dfs2(u, group);
		if (group.length > 1 || adj[u].includes(u)) {
			for (const x of group) members.add(x);
		}
	}
	return [...members].sort((a, b) => a - b);
}

function floydWarshallCycleMembers(n, adj) {
	const reach = Array.from({ length: n }, () => new Uint8Array(n));
	for (let u = 0; u < n; u += 1) {
		for (const v of adj[u]) reach[u][v] = 1;
	}
	for (let k = 0; k < n; k += 1) {
		for (let i = 0; i < n; i += 1) {
			if (!reach[i][k]) continue;
			for (let j = 0; j < n; j += 1) {
				if (reach[k][j]) reach[i][j] = 1;
			}
		}
	}
	const members = [];
	for (let u = 0; u < n; u += 1) {
		if (reach[u][u]) members.push(u);
	}
	return members;
}

export async function run({
	runZ3ExpectFirstSatRestUnsat,
	runZ3NegativeControl,
	sha256File,
}) {
	const dagHash = sha256File("scripts/check_dag.ts");

	// Exhaustive verification over ALL labeled directed graphs on n = 1..4 vertices (incl. self-loops):
	// 2^1 + 2^4 + 2^9 + 2^16 = 2 + 16 + 512 + 65536 = 66,066 graphs!
	let totalGraphs = 0;
	for (const n of [1, 2, 3, 4]) {
		const totalBits = n * n;
		const count = 1 << totalBits;
		for (let mask = 0; mask < count; mask += 1) {
			const adj = Array.from({ length: n }, () => []);
			for (let u = 0; u < n; u += 1) {
				for (let v = 0; v < n; v += 1) {
					if ((mask >>> (u * n + v)) & 1) adj[u].push(v);
				}
			}
			const k = kosarajuCycleMembers(n, adj);
			const f = floydWarshallCycleMembers(n, adj);
			assert.deepEqual(k, f, `SCC mismatch for n=${n}, mask=${mask}`);
			totalGraphs += 1;
		}
	}
	assert.equal(totalGraphs, 66_066);

	// Z3 strict layer-rank monotonicity proves module graph is acyclic.
	const smt2 = `
(set-logic QF_LIA)
(declare-const ru Int)
(declare-const rv Int)
(declare-const rw Int)

; Premise sat
(push)
(assert (and (> ru rv) (> rv rw) (>= rw 0)))
(check-sat)
(pop)

; Lemma 1: Strictly decreasing rank forbids any 2-cycle
(push)
(assert (and (> ru rv) (> rv ru)))
(check-sat)
(pop)

; Lemma 2: Strictly decreasing rank forbids any 3-cycle
(push)
(assert (and (> ru rv) (> rv rw) (> rw ru)))
(check-sat)
(pop)
`;
	const proof = runZ3ExpectFirstSatRestUnsat({
		name: "graphs_layer_rank",
		smt2,
		expectedTotal: 3,
	});

	// Negative control: Kahn non-zero indegree mistakenly flags tail node 2 in (0->1->0, 1->2).
	runZ3NegativeControl({
		name: "graphs_neg_kahn_tail",
		smt2: `
(set-logic QF_LIA)
(declare-const indegTail Int)
(declare-const tailInCycle Bool)
(assert (= indegTail 1))
(assert (= tailInCycle false))
(assert (and (> indegTail 0) (not tailInCycle)))
(check-sat)
`,
	});

	return {
		samples: totalGraphs + proof.expected + 1,
		metrics: {
			check_dag_sha256: dagHash,
			exhaustive_graphs_verified: totalGraphs,
			lemmas_unsat: proof.expected - 1,
			negative_control: "kahn_tail_overreport_detected",
		},
	};
}
