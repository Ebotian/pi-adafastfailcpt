// L0a: Pure graph and path utilities for ebt-basic-goal.
// Uses iterative Kahn's algorithm (topo order + blocked nodes) and iterative Kosaraju SCC
// (exact cycle members, excluding downstream acyclic tail nodes).
// No internal imports.

// Deduplicate an array while preserving first-seen order.
#let dedup-arr(items) = {
  let seen = (:)
  let out = ()
  for item in items {
    let k = if type(item) == str { item } else { repr(item) }
    if k not in seen {
      seen.insert(k, true)
      out.push(item)
    }
  }
  out
}

// DAG check combining iterative Kahn's topological sort with iterative Kosaraju SCC.
// Edges are (from, to) pairs; duplicate edges and unknown endpoints are ignored safely.
#let kahn-check(nodes, edges) = {
  let uniq-nodes = dedup-arr(nodes)
  let node-set = (:)
  let indeg = (:)
  let adj = (:)
  let radj = (:)
  for n in uniq-nodes {
    node-set.insert(n, true)
    indeg.insert(n, 0)
    adj.insert(n, ())
    radj.insert(n, ())
  }

  // Deduplicate directed edges (tracking self-loops separately).
  let seen-edges = (:)
  let self-loops = ()
  for e in edges {
    let u = e.at(0)
    let v = e.at(1)
    if u in node-set and v in node-set {
      if u == v {
        self-loops.push(u)
      } else {
        let ek = u + "\u{0}" + v
        if ek not in seen-edges {
          seen-edges.insert(ek, true)
          let cur = adj.at(u)
          cur.push(v)
          adj.insert(u, cur)
          let rcur = radj.at(v)
          rcur.push(u)
          radj.insert(v, rcur)
          indeg.insert(v, indeg.at(v) + 1)
        }
      }
    }
  }

  // 1. Iterative Kahn's algorithm for topological ordering & blocked residual nodes.
  let queue = ()
  for n in uniq-nodes {
    if indeg.at(n) == 0 {
      queue.push(n)
    }
  }
  let topo = ()
  let head = 0
  while head < queue.len() {
    let u = queue.at(head)
    head += 1
    topo.push(u)
    for v in adj.at(u) {
      let next-deg = indeg.at(v) - 1
      indeg.insert(v, next-deg)
      if next-deg == 0 {
        queue.push(v)
      }
    }
  }
  let topo-set = (:)
  for n in topo {
    topo-set.insert(n, true)
  }
  let blocked-nodes = uniq-nodes.filter(n => n not in topo-set)

  // 2. Iterative Kosaraju SCC to isolate exact cycle members (O(V + E), zero recursion).
  let visited = (:)
  let order = ()
  for start in uniq-nodes {
    if start not in visited {
      let stack = ((start, false),)
      while stack.len() > 0 {
        let frame = stack.pop()
        let u = frame.at(0)
        let expanded = frame.at(1)
        if expanded {
          order.push(u)
        } else if u not in visited {
          visited.insert(u, true)
          stack.push((u, true))
          for v in adj.at(u) {
            if v not in visited {
              stack.push((v, false))
            }
          }
        }
      }
    }
  }

  let assigned = (:)
  let cycle-sccs = ()
  let multi-scc-nodes = (:)
  for start in order.rev() {
    if start not in assigned {
      let comp = ()
      let stack = (start,)
      while stack.len() > 0 {
        let u = stack.pop()
        if u not in assigned {
          assigned.insert(u, true)
          comp.push(u)
          for v in radj.at(u) {
            if v not in assigned {
              stack.push(v)
            }
          }
        }
      }
      if comp.len() >= 2 {
        cycle-sccs.push(comp)
        for n in comp {
          multi-scc-nodes.insert(n, true)
        }
      }
    }
  }

  for s in dedup-arr(self-loops) {
    if s not in multi-scc-nodes {
      cycle-sccs.push((s,))
    }
  }

  let cycle-nodes = ()
  for scc in cycle-sccs {
    for n in scc {
      cycle-nodes.push(n)
    }
  }
  cycle-nodes = dedup-arr(cycle-nodes)

  (
    acyclic: cycle-nodes.len() == 0,
    topo_order: topo,
    cycle_nodes: cycle-nodes,
    cycle_sccs: cycle-sccs,
    blocked_nodes: blocked-nodes,
  )
}

// Extract parent directory of a POSIX-style relative path.
#let parent-dir(path) = {
  let clean = path.trim("/").replace("\\", "/")
  let parts = clean.split("/").filter(p => p != "" and p != ".")
  if parts.len() <= 1 {
    "."
  } else {
    parts.slice(0, parts.len() - 1).join("/")
  }
}

// Number of directory segments above the filename (e.g. "a.rs" -> 0, "src/a.rs" -> 1, "src/core/a.rs" -> 2).
#let path-depth(path) = {
  let d = parent-dir(path)
  if d == "." { 0 } else { d.split("/").len() }
}
