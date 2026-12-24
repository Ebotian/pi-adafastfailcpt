// L0a: Declarative KV schema macros for ebt-basic-goal.
// Every macro emits JSON-serializable #metadata(...) <label> for `typst eval --in`
// and renders a compact, high-SNR visual block for PDF/HTML output.
// No internal imports.

#let _norm-array(v) = {
  if v == none { () }
  else if type(v) == array { v }
  else { (v,) }
}

#let _to-str(v) = {
  if type(v) == str { v }
  else if type(v) == bool { if v { "true" } else { "false" } }
  else if v == none { "none" }
  else if type(v) in (int, float) { str(v) }
  else { repr(v) }
}

#let _join-arr(arr, sep) = {
  if arr.len() == 0 { "" } else { arr.map(x => _to-str(x)).join(sep) }
}

#let _kv-grid(pairs) = {
  set text(size: 8.5pt)
  grid(
    columns: (auto, 1fr),
    column-gutter: 8pt,
    row-gutter: 3pt,
    ..pairs.map(((k, v)) => (strong(k + ":"), v)).flatten(),
  )
}

#let _card(tag, id, title, accent: rgb("#1f4e79"), body) = block(
  width: 100%,
  breakable: true,
  stroke: (left: 2.5pt + accent, rest: 0.4pt + luma(215)),
  inset: (x: 8pt, y: 6pt),
  radius: 2pt,
  below: 6pt,
)[
  #set text(size: 8.5pt)
  #grid(
    columns: (auto, auto, 1fr),
    column-gutter: 6pt,
    align: horizon,
    box(fill: accent, inset: (x: 4pt, y: 1.5pt), radius: 1.5pt, text(fill: white, size: 7pt, weight: "bold", tag)),
    raw(id),
    if title != none and title != "" { strong(title) } else { [] },
  )
  #if body != none {
    v(3pt)
    body
  }
]

// 4-source evidence kinds are fixed and enforced per goal by lib/checks.typ.
#let goal(
  id: "",
  title: "",
  time-budget: "",
  space-budget: "",
  snr-runtime: "",
  snr-static: "",
  tradeoffs: (),
  body: none,
) = {
  let rec = (
    id: id,
    title: title,
    time_budget: time-budget,
    space_budget: space-budget,
    snr_runtime: snr-runtime,
    snr_static: snr-static,
    tradeoffs: _norm-array(tradeoffs),
  )
  [
    #metadata(rec) <goal>
    #_card("GOAL", id, title, accent: rgb("#1b4965"))[
      #_kv-grid((
        ("Time Budget", time-budget),
        ("Space Budget", space-budget),
        ("SNR (Runtime)", snr-runtime),
        ("SNR (Static)", snr-static),
        ("Required Evidence", "code, paper, probe, oss (fixed)"),
        ..if _norm-array(tradeoffs).len() > 0 { (("Trade-offs", _norm-array(tradeoffs).join(" | ")),) } else { () },
      ))
      #if body != none {
        v(3pt)
        body
      }
    ]
  ]
}

#let evidence(
  id: "",
  kind: "",
  goals: (),
  source: "",
  summary: "",
  metrics: (:),
) = {
  let gs = _norm-array(goals)
  let rec = (
    id: id,
    kind: kind,
    goals: gs,
    source: source,
    summary: summary,
    metrics: metrics,
  )
  [
    #metadata(rec) <evidence>
    #_card("EV:" + upper(kind), id, source, accent: rgb("#2d6a4f"))[
      #_kv-grid((
        ("Goals", if gs.len() > 0 { raw(gs.join(", ")) } else { "—" }),
        ("Summary", summary),
      ))
      #if metrics.len() > 0 {
        v(2pt)
        text(size: 7.8pt, fill: luma(70), raw(metrics.pairs().map(((k, v)) => k + "=" + _to-str(v)).join("  ")))
      }
    ]
  ]
}

#let algo(
  id: "",
  name: "",
  domain: "",
  formula: none,
  complexity: (:),
  error-bound: none,
  priors: (:),
  evidence: (),
  body: none,
) = {
  let ev = _norm-array(evidence)
  // Normalize prior entries so optional fields remain JSON-serializable.
  let norm-priors = (:)
  for (k, v) in priors.pairs() {
    norm-priors.insert(k, (
      mode: v.at("mode", default: ""),
      spec: v.at("spec", default: ""),
      basis: v.at("basis", default: ""),
      evidence: _norm-array(v.at("evidence", default: ())),
      justification: v.at("justification", default: ""),
    ))
  }
  let rec = (
    id: id,
    name: name,
    domain: domain,
    formula: formula,
    complexity: complexity,
    error_bound: error-bound,
    priors: norm-priors,
    evidence: ev,
  )
  let prior-rows = norm-priors.pairs().map(((k, v)) => {
    let just-cell = if v.mode == "deviated" {
      let prefix = (
        if v.basis != "" { "[" + v.basis + "]" } else { "" },
        if v.evidence.len() > 0 { "(" + _join-arr(v.evidence, ", ") + ")" } else { "" },
      ).filter(x => x != "").join(" ")
      if prefix != "" { [#raw(prefix) — #v.justification] } else { v.justification }
    } else {
      v.justification
    }
    (
      raw(k),
      text(
        weight: "bold",
        fill: if v.mode == "adopted" { rgb("#2d6a4f") } else { rgb("#9c4221") },
        upper(if v.mode != "" { v.mode } else { "missing" }),
      ),
      v.spec,
      just-cell,
    )
  })
  let formula-txt = if formula == true {
    text(fill: rgb("#3c096c"), weight: "bold", "true (requires FV on linked #req)")
  } else if formula == false {
    raw("false")
  } else {
    text(fill: rgb("#9b2226"), weight: "bold", "missing (set true|false)")
  }
  [
    #metadata(rec) <algo>
    #_card("ALGO", id, name + " (" + domain + ")", accent: rgb("#3c096c"))[
      #_kv-grid((
        ("Formula", formula-txt),
        ("Complexity", if complexity.len() > 0 { raw(complexity.pairs().map(((k, v)) => k + "=" + _to-str(v)).join("  ")) } else { "—" }),
        ("Error Bound", if error-bound != none { raw(_to-str(error-bound)) } else { "exact / none" }),
        ("Evidence", if ev.len() > 0 { raw(_join-arr(ev, ", ")) } else { "—" }),
      ))
      #if prior-rows.len() > 0 {
        v(3pt)
        table(
          columns: (auto, auto, 1.2fr, 1.6fr),
          stroke: 0.4pt + luma(210),
          inset: 4pt,
          fill: (x, y) => if y == 0 { luma(242) } else { none },
          table.header([*Prior*], [*Mode*], [*Spec*], [*Basis / Evidence / Justification*]),
          ..prior-rows.flatten(),
        )
      }
      #if body != none {
        v(3pt)
        body
      }
    ]
  ]
}

#let layer(
  id: "",
  rank: 0,
  name: "",
  dir: "",
  responsibility: "",
) = {
  let rec = (
    id: id,
    rank: rank,
    name: name,
    dir: dir,
    responsibility: responsibility,
  )
  [
    #metadata(rec) <layer>
    #_card("L" + str(rank), id, name + " — " + dir, accent: rgb("#4a5568"))[
      #responsibility
    ]
  ]
}

#let module(
  id: "",
  layer: "",
  path: "",
  deps: (),
  fns: (),
  responsibility: "",
) = {
  let d = _norm-array(deps)
  let fn-list = _norm-array(fns).map(f => (
    name: f.at("name", default: ""),
    deps: _norm-array(f.at("deps", default: ())),
  ))
  let rec = (
    id: id,
    layer: layer,
    path: path,
    deps: d,
    fns: fn-list,
    responsibility: responsibility,
  )
  [
    #metadata(rec) <module>
    #_card("MOD", id, path + " [" + layer + "]", accent: rgb("#2c5282"))[
      #_kv-grid((
        ("Responsibility", responsibility),
        ("Deps", if d.len() > 0 { raw(d.join(", ")) } else { text(fill: luma(110), "(none)") }),
        ("Functions", if fn-list.len() > 0 {
          fn-list.map(f => raw(f.name + "(" + f.deps.join(", ") + ")")).join("; ")
        } else { text(fill: luma(110), "(none)") }),
      ))
    ]
  ]
}

// Verification priority hierarchy: fv > live > regression > point.
// Hard domain mandates (enforced by lib/checks.typ):
//   binary: true  => verify-tier MUST include "live" (real-env real-tool execution)
//   formula: true => verify-tier MUST include "fv"   (formal verification)
#let req(
  id: "",
  goal: "",
  rfc: "MUST",
  statement: "",
  owners: (),
  algo: none,
  evidence: (),
  verify-method: ("T",),
  verify-tier: (),
  binary: none,
  formula: none,
  tier-justification: "",
  verify-level: "unit",
  probe: "",
  probes: (:),
  probe-rev: 1,
  metrics: (:),
) = {
  let vm = _norm-array(verify-method)
  let vt = _norm-array(verify-tier)
  let own = _norm-array(owners)
  let ev = _norm-array(evidence)
  let raw-probes = (:)
  for (k, v) in probes.pairs() {
    raw-probes.insert(_to-str(k), _to-str(v))
  }
  let tier-probes = if raw-probes.len() > 0 {
    raw-probes
  } else if probe != "" and vt.len() == 1 {
    let d = (:)
    d.insert(_to-str(vt.at(0)), probe)
    d
  } else {
    (:)
  }
  let probe-display = if raw-probes.len() > 0 {
    let parts = ()
    for t in vt {
      let tk = _to-str(t)
      if tk in raw-probes {
        parts.push(tk + ": " + raw-probes.at(tk))
      }
    }
    for (k, v) in raw-probes.pairs() {
      if k not in vt {
        parts.push(k + ": " + v)
      }
    }
    _join-arr(parts, " | ")
  } else {
    probe
  }
  let rec = (
    id: id,
    goal: goal,
    rfc: rfc,
    statement: statement,
    owners: own,
    algo: algo,
    evidence: ev,
    verify_method: vm,
    verify_tier: vt,
    binary: binary,
    formula: formula,
    tier_justification: tier-justification,
    verify_level: verify-level,
    probe: probe,
    probes: raw-probes,
    tier_probes: tier-probes,
    probe_display: probe-display,
    probe_rev: probe-rev,
    metrics: metrics,
  )
  let rfc-color = if rfc in ("MUST", "MUST NOT", "SHALL", "SHALL NOT", "REQUIRED") {
    rgb("#9b2226")
  } else if rfc in ("SHOULD", "SHOULD NOT", "RECOMMENDED") {
    rgb("#b7791f")
  } else {
    rgb("#4a5568")
  }
  let b-txt = if type(binary) == bool { _to-str(binary) } else { "missing" }
  let f-txt = if type(formula) == bool { _to-str(formula) } else { "missing" }
  let vt-txt = if vt.len() > 0 { _join-arr(vt, "+") } else { "missing" }
  [
    #metadata(rec) <req>
    #_card(rfc, id, "Goal: " + goal, accent: rfc-color)[
      #statement
      #v(2pt)
      #_kv-grid((
        ("Owners", if own.len() > 0 { raw(_join-arr(own, ", ")) } else { "—" }),
        ("Algo", if algo != none { raw(algo) } else { "—" }),
        ("Evidence", if ev.len() > 0 { raw(_join-arr(ev, ", ")) } else { "—" }),
        ("Surfaces", raw("binary=" + b-txt + "  formula=" + f-txt)),
        ("Verify", raw("tier=" + vt-txt + "  IADT=" + _join-arr(vm, ",") + "  level=" + verify-level + "  rev=" + str(probe-rev))),
        ..if tier-justification != "" { (("Tier Justification", tier-justification),) } else { () },
        ("Probe", if probe-display != "" { raw(probe-display) } else { "—" }),
      ))
    ]
  ]
}

#let todo(
  id: "",
  title: "",
  reqs: (),
  modules: (),
  deps: (),
  status: "pending",
) = {
  let rs = _norm-array(reqs)
  let ms = _norm-array(modules)
  let ds = _norm-array(deps)
  let rec = (
    id: id,
    title: title,
    reqs: rs,
    modules: ms,
    deps: ds,
    status: status,
  )
  let scol = if status == "verified" { rgb("#2d6a4f") }
    else if status == "active" { rgb("#2b6cb0") }
    else if status == "blocked" { rgb("#9b2226") }
    else if status == "dropped" { luma(130) }
    else { rgb("#718096") }
  [
    #metadata(rec) <todo>
    #_card("TODO:" + upper(status), id, title, accent: scol)[
      #_kv-grid((
        ("Reqs", if rs.len() > 0 { raw(rs.join(", ")) } else { "—" }),
        ("Modules", if ms.len() > 0 { raw(ms.join(", ")) } else { "—" }),
        ("Deps", if ds.len() > 0 { raw(ds.join(", ")) } else { "(root)" }),
      ))
    ]
  ]
}

// Safe-by-default: status and tier default to "" (fail validation unless explicitly set).
#let probe-run(
  id: "",
  ts: "",
  seq: 0,
  targets: (),
  tier: "",
  cmd: "",
  probe-rev: 1,
  status: "",
  artifact: "",
  metrics: (:),
  note: "",
) = {
  let tg = _norm-array(targets)
  let rec = (
    id: id,
    ts: ts,
    seq: seq,
    targets: tg,
    tier: tier,
    cmd: cmd,
    probe_rev: probe-rev,
    status: status,
    artifact: artifact,
    metrics: metrics,
    note: note,
  )
  let pcol = if status == "pass" { rgb("#2d6a4f") }
    else if status == "fail" { rgb("#9b2226") }
    else { rgb("#718096") }
  let tier-lbl = if tier != "" { tier } else { "tier:missing" }
  [
    #metadata(rec) <probe-run>
    #_card("PROBE:" + upper(if status != "" { status } else { "missing" }), id, ts + "#" + str(seq) + " [" + tier-lbl + ", rev " + str(probe-rev) + "]", accent: pcol)[
      #_kv-grid((
        ("Targets", if tg.len() > 0 { raw(_join-arr(tg, ", ")) } else { "—" }),
        ("Tier", raw(tier-lbl)),
        ("Cmd", if cmd != "" { raw(cmd) } else { "—" }),
        ..if artifact != "" { (("Artifact", raw(artifact)),) } else { () },
        ..if metrics.len() > 0 { (("Metrics", raw(metrics.pairs().map(((k, v)) => k + "=" + _to-str(v)).join("  "))),) } else { () },
        ..if note != "" { (("Note", note),) } else { () },
      ))
    ]
  ]
}

#let delta(
  id: "",
  ts: "",
  targets: (),
  kind: "amend",
  reason: "",
  evidence: (),
) = {
  let tg = _norm-array(targets)
  let ev = _norm-array(evidence)
  let rec = (
    id: id,
    ts: ts,
    targets: tg,
    kind: kind,
    reason: reason,
    evidence: ev,
  )
  [
    #metadata(rec) <delta>
    #_card("DELTA:" + upper(kind), id, ts, accent: rgb("#744210"))[
      #_kv-grid((
        ("Targets", if tg.len() > 0 { raw(tg.join(", ")) } else { "—" }),
        ("Reason", reason),
        ("Evidence", if ev.len() > 0 { raw(ev.join(", ")) } else { "—" }),
      ))
    ]
  ]
}
