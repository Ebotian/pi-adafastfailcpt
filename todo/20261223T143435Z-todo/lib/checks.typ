// L0c: Pure Typst >= 0.15 static & dynamic validation engine + dashboard renderers.
// Zero external dependencies. Invoked inside ONE #context block in main.typ.

#import "graph.typ": dedup-arr, kahn-check, parent-dir, path-depth
#import "rvtm.typ": owner-module, latest-probe-for, derive-vcrm, derive-rvtm, derive-coupling-metrics

#let RFC2119 = (
  "MUST", "MUST NOT", "SHALL", "SHALL NOT",
  "SHOULD", "SHOULD NOT", "MAY",
  "REQUIRED", "RECOMMENDED", "OPTIONAL",
)
#let MANDATORY-RFC = ("MUST", "MUST NOT", "SHALL", "SHALL NOT", "REQUIRED")
#let IADT = ("I", "A", "D", "T")
// Strict descending verification priority: FV > Live > Regression (pre-existing) > Point.
#let VERIFY-TIERS = ("fv", "live", "regression", "point")
#let TIER-RANK = (fv: 0, live: 1, regression: 2, point: 3)
#let EVIDENCE-KINDS = ("code", "paper", "probe", "oss")
#let PRIOR-KEYS = ("parallel", "probabilistic", "rolling", "continuous")
#let PRIOR-MODES = ("adopted", "deviated")
#let DEVIATION-BASES = ("complexity", "probe", "invariant", "budget")
#let EVIDENCED-BASES = ("complexity", "probe", "budget")
#let BANNED-JUSTIFICATIONS = ("simpler", "simple", "easier", "easy", "tbd", "todo", "n/a", "none", "later")
#let TODO-STATUSES = ("pending", "active", "blocked", "verified", "dropped")
#let PROBE-STATUSES = ("pass", "fail", "skip")
#let DELTA-KINDS = ("amend", "scope", "tradeoff", "prune")
#let UTC-RE = regex("^[0-9]{8}T[0-9]{6}Z$")

#let _to-s(v) = {
  if type(v) == str { v }
  else if type(v) == bool { if v { "true" } else { "false" } }
  else if v == none { "none" }
  else if type(v) in (int, float) { str(v) }
  else { repr(v) }
}

#let _join-s(items, sep) = {
  if items.len() == 0 { "" } else { items.map(x => _to-s(x)).join(sep) }
}

// Strict Gregorian calendar + clock check for ISO 8601 basic UTC (YYYYMMDDTHHMMSSZ).
#let is-valid-utc(ts) = {
  if type(ts) != str or ts.match(UTC-RE) == none {
    false
  } else {
    let y = int(ts.slice(0, 4))
    let mo = int(ts.slice(4, 6))
    let d = int(ts.slice(6, 8))
    let hh = int(ts.slice(9, 11))
    let mm = int(ts.slice(11, 13))
    let ss = int(ts.slice(13, 15))
    let leap = (calc.rem(y, 4) == 0 and calc.rem(y, 100) != 0) or calc.rem(y, 400) == 0
    if mo < 1 or mo > 12 {
      false
    } else {
      let max-days = (31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
      d >= 1 and d <= max-days.at(mo - 1) and hh >= 0 and hh <= 23 and mm >= 0 and mm <= 59 and ss >= 0 and ss <= 59
    }
  }
}

#let _check-unique-ids(kind, items, errors, global-owner) = {
  let seen = (:)
  for it in items {
    let id = it.id
    if type(id) != str or id.trim() == "" {
      errors.push(kind + ": empty id")
    } else if id in seen {
      errors.push(kind + ": duplicate id '" + id + "'")
    } else {
      seen.insert(id, true)
      if id in global-owner {
        errors.push("global ID collision: '" + id + "' used by both '" + global-owner.at(id) + "' and '" + kind + "'")
      } else {
        global-owner.insert(id, kind)
      }
    }
  }
  (errors, seen, global-owner)
}

#let evaluate-all(
  phase: "pre",
  strict: false,
  goals: (),
  evidences: (),
  algos: (),
  layers: (),
  modules: (),
  reqs: (),
  todos: (),
  probes: (),
  deltas: (),
) = {
  let errors = ()
  let warnings = ()

  // 1. Phase validation
  if phase not in ("pre", "sync", "post") {
    errors.push("invalid phase '" + str(phase) + "' (expected pre|sync|post)")
  }

  // 2. Global ID uniqueness across ALL 9 entity tables
  let global-owner = (:)
  let (e1, goal-map, go1) = _check-unique-ids("goal", goals, errors, global-owner); errors = e1; global-owner = go1
  let (e2, ev-map, go2) = _check-unique-ids("evidence", evidences, errors, global-owner); errors = e2; global-owner = go2
  let (e3, algo-map, go3) = _check-unique-ids("algo", algos, errors, global-owner); errors = e3; global-owner = go3
  let (e4, layer-map, go4) = _check-unique-ids("layer", layers, errors, global-owner); errors = e4; global-owner = go4
  let (e5, mod-map, go5) = _check-unique-ids("module", modules, errors, global-owner); errors = e5; global-owner = go5
  let (e6, req-map, go6) = _check-unique-ids("req", reqs, errors, global-owner); errors = e6; global-owner = go6
  let (e7, todo-map, go7) = _check-unique-ids("todo", todos, errors, global-owner); errors = e7; global-owner = go7
  let (e8, probe-map, go8) = _check-unique-ids("probe-run", probes, errors, global-owner); errors = e8; global-owner = go8
  let (e9, delta-map, go9) = _check-unique-ids("delta", deltas, errors, global-owner); errors = e9; global-owner = go9

  // 3. Non-empty project invariants (fail closed on empty starter/plan)
  if goals.len() == 0 {
    errors.push("project must define at least one #goal")
  }
  if modules.len() == 0 {
    errors.push("project must define at least one #module")
  }
  if reqs.len() == 0 {
    errors.push("project must define at least one #req")
  }

  // Lookup dicts + layer rank / module function uniqueness checks
  let layer-by-id = (:)
  let rank-owner = (:)
  for l in layers {
    layer-by-id.insert(l.id, l)
    if type(l.rank) != int or l.rank < 0 {
      errors.push("layer '" + l.id + "': rank must be a non-negative integer (got " + str(l.rank) + ")")
    } else if str(l.rank) in rank-owner {
      errors.push("layer '" + l.id + "': duplicate rank " + str(l.rank) + " (already used by '" + rank-owner.at(str(l.rank)) + "')")
    } else {
      rank-owner.insert(str(l.rank), l.id)
    }
  }

  let mod-by-id = (:)
  let mod-fns-map = (:)
  for m in modules {
    mod-by-id.insert(m.id, m)
    let fset = (:)
    for f in m.fns {
      if type(f.name) != str or f.name.trim() == "" {
        errors.push("module '" + m.id + "': function has empty name")
      } else if f.name in fset {
        errors.push("module '" + m.id + "': duplicate function name '" + f.name + "'")
      } else {
        fset.insert(f.name, true)
      }
    }
    mod-fns-map.insert(m.id, fset)
  }

  let ev-by-id = (:)
  for ev in evidences {
    ev-by-id.insert(ev.id, ev)
  }
  let algo-by-id = (:)
  for a in algos {
    algo-by-id.insert(a.id, a)
  }
  let req-by-id = (:)
  for r in reqs {
    req-by-id.insert(r.id, r)
  }
  let todo-by-id = (:)
  for t in todos {
    todo-by-id.insert(t.id, t)
  }

  // 4. Enums, non-hollow goals, probe fields, strict UTC timestamps & tie-conflict check
  for g in goals {
    for (fld, val) in (
      ("title", g.title),
      ("time-budget", g.time_budget),
      ("space-budget", g.space_budget),
      ("snr-runtime", g.snr_runtime),
      ("snr-static", g.snr_static),
    ) {
      if type(val) != str or val.trim() == "" {
        errors.push("goal '" + g.id + "': field '" + fld + "' must be non-empty")
      }
    }
  }

  for ev in evidences {
    if ev.kind not in EVIDENCE-KINDS {
      errors.push("evidence '" + ev.id + "': invalid kind '" + str(ev.kind) + "'")
    }
    if ev.source.trim() == "" {
      errors.push("evidence '" + ev.id + "': source must be non-empty")
    }
    if ev.summary.trim() == "" {
      errors.push("evidence '" + ev.id + "': summary must be non-empty")
    }
    if ev.goals.len() == 0 {
      errors.push("evidence '" + ev.id + "': must link at least one goal via goals:")
    }
    for gid in ev.goals {
      if gid not in goal-map {
        errors.push("evidence '" + ev.id + "': unknown goal '" + str(gid) + "'")
      }
    }
  }

  for r in reqs {
    if r.rfc not in RFC2119 {
      errors.push("req '" + r.id + "': invalid RFC2119 keyword '" + str(r.rfc) + "'")
    }
    if r.verify_method.len() == 0 {
      errors.push("req '" + r.id + "': empty verify_method (must use I/A/D/T)")
    }
    for vm in r.verify_method {
      if vm not in IADT {
        errors.push("req '" + r.id + "': invalid verify_method '" + str(vm) + "' (expected I|A|D|T)")
      }
    }
    if type(r.binary) != bool {
      errors.push("req '" + r.id + "': field 'binary' must be explicitly true or false (whether requirement involves binary files/formats/executables)")
    }
    if type(r.formula) != bool {
      errors.push("req '" + r.id + "': field 'formula' must be explicitly true or false (whether requirement involves explicit mathematical formulas)")
    }
    if r.verify_tier.len() == 0 {
      errors.push("req '" + r.id + "': empty verify-tier (expected priority order: fv > live > regression > point)")
    }
    let valid-tiers = ()
    for vt in r.verify_tier {
      if vt not in VERIFY-TIERS {
        errors.push("req '" + r.id + "': invalid verify-tier '" + _to-s(vt) + "' (expected fv|live|regression|point)")
      } else {
        valid-tiers.push(vt)
      }
    }
    if dedup-arr(r.verify_tier).len() != r.verify_tier.len() {
      errors.push("req '" + r.id + "': duplicate entries in verify-tier (" + _join-s(r.verify_tier, ", ") + ")")
    } else if valid-tiers.len() == r.verify_tier.len() and valid-tiers.len() > 1 {
      for idx in range(valid-tiers.len() - 1) {
        let a-t = valid-tiers.at(idx)
        let b-t = valid-tiers.at(idx + 1)
        if TIER-RANK.at(a-t) > TIER-RANK.at(b-t) {
          errors.push("req '" + r.id + "': verify-tier must follow descending priority order fv > live > regression > point (got: " + _join-s(r.verify_tier, ", ") + ")")
        }
      }
    }
    // Hard domain verification mandates (cannot be waived or downgraded):
    // 1. Involving binary files => MUST undergo live real-environment real-tool execution ('live').
    // 2. Involving explicit mathematical formulas => MUST undergo formal verification ('fv').
    if r.binary == true and "live" not in r.verify_tier {
      errors.push("req '" + r.id + "': involves binary files (binary: true) -> verify-tier MUST include 'live' (real-environment real-tool execution)")
    }
    if r.formula == true and "fv" not in r.verify_tier {
      errors.push("req '" + r.id + "': involves explicit mathematical formula (formula: true) -> verify-tier MUST include 'fv' (formal verification)")
    }
    // IADT <-> verify-tier coherence checks
    if "fv" in valid-tiers and "A" not in r.verify_method {
      errors.push("req '" + r.id + "': verify-tier 'fv' requires 'A' (formal analysis/proof) in verify-method")
    }
    if "live" in valid-tiers and "T" not in r.verify_method and "D" not in r.verify_method {
      errors.push("req '" + r.id + "': verify-tier 'live' requires 'T' or 'D' in verify-method")
    }
    if ("regression" in valid-tiers or "point" in valid-tiers) and "T" not in r.verify_method {
      errors.push("req '" + r.id + "': verify-tier regression/point requires 'T' in verify-method")
    }
    // Priority degradation check: dropping below 'live' (no 'fv' and no 'live') requires substantive justification.
    if valid-tiers.len() > 0 and "fv" not in valid-tiers and "live" not in valid-tiers {
      let tj = r.tier_justification.trim()
      if tj == "" or lower(tj) in BANNED-JUSTIFICATIONS or tj.len() < 12 {
        errors.push("req '" + r.id + "': degrading verify-tier below 'live' to (" + _join-s(valid-tiers, ", ") + ") requires substantive tier-justification (>= 12 chars, non-placeholder)")
      }
    }
    // Anti-gaming check for 'regression': must cite pre-existing code/probe evidence (newly written unit tests are 'point', not 'regression').
    if "regression" in valid-tiers {
      let has-existing-ev = r.evidence.any(eid => eid in ev-by-id and ev-by-id.at(eid).kind in ("code", "probe"))
      if not has-existing-ev {
        errors.push("req '" + r.id + "': verify-tier 'regression' (pre-existing regression suite) must cite at least one 'code' or 'probe' evidence ID documenting the existing suite")
      }
    }
    // Per-tier probe declaration checks
    if r.probe.trim() != "" and r.probes.len() > 0 {
      errors.push("req '" + r.id + "': set either 'probe' (single-tier shorthand) or 'probes' dictionary, not both")
    }
    if r.verify_tier.len() > 1 and r.probe.trim() != "" {
      errors.push("req '" + r.id + "': multi-tier verify-tier (" + _join-s(r.verify_tier, ", ") + ") must declare distinct per-tier commands via probes: (tier: \"cmd\", ...)")
    }
    for (pk, pv) in r.probes.pairs() {
      if pk not in r.verify_tier {
        errors.push("req '" + r.id + "': probes key '" + pk + "' is not declared in verify-tier (" + _join-s(r.verify_tier, ", ") + ")")
      }
    }
    let seen-tier-cmds = (:)
    for vt in valid-tiers {
      let c = r.tier_probes.at(vt, default: "").trim()
      if c != "" {
        if c in seen-tier-cmds {
          errors.push("req '" + r.id + "': tier '" + vt + "' reuses identical probe command as tier '" + seen-tier-cmds.at(c) + "' (each tier must invoke its own distinct verification tool/command)")
        } else {
          seen-tier-cmds.insert(c, vt)
        }
      } else if r.probes.len() > 0 {
        errors.push("req '" + r.id + "': probes dictionary missing non-empty command for declared tier '" + vt + "'")
      }
    }
    if type(r.probe_rev) != int or r.probe_rev < 1 {
      errors.push("req '" + r.id + "': probe-rev must be an integer >= 1 (got " + str(r.probe_rev) + ")")
    }
  }

  for t in todos {
    if t.status not in TODO-STATUSES {
      errors.push("todo '" + t.id + "': invalid status '" + str(t.status) + "'")
    }
  }

  let probe-slot-owner = (:)
  for p in probes {
    if p.status not in PROBE-STATUSES {
      errors.push("probe-run '" + p.id + "': invalid status '" + _to-s(p.status) + "' (must explicitly set pass|fail|skip)")
    }
    if p.tier not in VERIFY-TIERS {
      errors.push("probe-run '" + p.id + "': invalid tier '" + _to-s(p.tier) + "' (must explicitly set fv|live|regression|point)")
    }
    if not is-valid-utc(p.ts) {
      errors.push("probe-run '" + p.id + "': ts '" + str(p.ts) + "' is not a valid ISO 8601 basic UTC timestamp (YYYYMMDDTHHMMSSZ)")
    }
    if type(p.seq) != int or p.seq < 0 {
      errors.push("probe-run '" + p.id + "': seq must be a non-negative integer (got " + str(p.seq) + ")")
    }
    if type(p.probe_rev) != int or p.probe_rev < 1 {
      errors.push("probe-run '" + p.id + "': probe-rev must be an integer >= 1 (got " + str(p.probe_rev) + ")")
    }
    if p.status in ("pass", "fail") and p.cmd.trim() == "" {
      errors.push("probe-run '" + p.id + "': status '" + p.status + "' requires non-empty cmd")
    }
    if p.status == "skip" and p.note.trim() == "" {
      errors.push("probe-run '" + p.id + "': status 'skip' requires non-empty note explaining reason")
    }
    if is-valid-utc(p.ts) and type(p.seq) == int and p.seq >= 0 {
      for tid in p.targets {
        let slot = tid + "\u{0}" + p.ts + "\u{0}" + str(p.seq)
        if slot in probe-slot-owner {
          errors.push("ambiguous probe ordering: '" + probe-slot-owner.at(slot) + "' and '" + p.id + "' share target '" + tid + "', ts '" + p.ts + "', seq " + str(p.seq) + " — increment seq or use distinct UTC timestamps")
        } else {
          probe-slot-owner.insert(slot, p.id)
        }
      }
    }
  }

  for d in deltas {
    if d.kind not in DELTA-KINDS {
      errors.push("delta '" + d.id + "': invalid kind '" + str(d.kind) + "'")
    }
    if not is-valid-utc(d.ts) {
      errors.push("delta '" + d.id + "': ts '" + str(d.ts) + "' is not a valid ISO 8601 basic UTC timestamp (YYYYMMDDTHHMMSSZ)")
    }
  }

  // 5. Fixed 4-source evidence completeness per goal (cannot be bypassed by empty field)
  for g in goals {
    let goal-ev-kinds = (:)
    for ev in evidences {
      if g.id in ev.goals {
        goal-ev-kinds.insert(ev.kind, true)
      }
    }
    for k in EVIDENCE-KINDS {
      if k not in goal-ev-kinds {
        errors.push("goal '" + g.id + "': missing required evidence kind '" + k + "' linked via evidence.goals")
      }
    }
  }

  // 6. Algorithm formula flag, 4-prior completeness & structured deviation justification
  for a in algos {
    if type(a.formula) != bool {
      errors.push("algo '" + a.id + "': field 'formula' must be explicitly true or false (whether operator involves explicit mathematical formulas)")
    } else if a.formula == true {
      let covering-fv-reqs = reqs.filter(r => {
        if r.algo != a.id or r.formula != true {
          false
        } else {
          let active-ts = todos.filter(t => r.id in t.reqs and t.status != "dropped")
          active-ts.len() > 0
        }
      })
      if covering-fv-reqs.len() == 0 {
        errors.push("algo '" + a.id + "': formula: true requires at least one linked #req (algo: \"" + a.id + "\") with formula: true, 'fv' verification, and a non-dropped #todo")
      }
    }
    if a.evidence.len() == 0 {
      errors.push("algo '" + a.id + "': must cite at least one evidence ID")
    }
    for eid in a.evidence {
      if eid not in ev-map {
        errors.push("algo '" + a.id + "': unknown evidence '" + eid + "'")
      }
    }
    for pk in PRIOR-KEYS {
      if pk not in a.priors {
        errors.push("algo '" + a.id + "': missing prior '" + pk + "'")
      } else {
        let pv = a.priors.at(pk)
        let mode = pv.at("mode", default: "")
        let basis = pv.at("basis", default: "").trim()
        let pevs = pv.at("evidence", default: ())
        let just = pv.at("justification", default: "").trim()
        if mode not in PRIOR-MODES {
          errors.push("algo '" + a.id + "' prior '" + pk + "': invalid mode '" + mode + "' (expected adopted|deviated)")
        } else if mode == "deviated" {
          if basis not in DEVIATION-BASES {
            errors.push("algo '" + a.id + "' prior '" + pk + "': deviated mode requires basis in (" + DEVIATION-BASES.join("|") + ")")
          }
          if just == "" or lower(just) in BANNED-JUSTIFICATIONS or just.len() < 12 {
            errors.push("algo '" + a.id + "' prior '" + pk + "': deviated justification must be substantive (>= 12 chars, non-placeholder)")
          }
          for pe in pevs {
            if pe not in ev-map and pe not in probe-map {
              errors.push("algo '" + a.id + "' prior '" + pk + "': unknown deviation evidence '" + str(pe) + "'")
            }
          }
          if basis in EVIDENCED-BASES and pevs.len() == 0 {
            errors.push("algo '" + a.id + "' prior '" + pk + "': basis '" + basis + "' requires citing at least one evidence/probe ID")
          }
        }
      }
    }
  }

  // 7. Referential integrity across modules, functions, reqs, todos, probes, deltas
  let mod-edges = ()
  let fn-nodes = ()
  let fn-edges = ()

  for m in modules {
    if m.layer not in layer-by-id {
      errors.push("module '" + m.id + "': unknown layer '" + m.layer + "'")
    }
    let dep-set = (:)
    for d in m.deps {
      dep-set.insert(d, true)
      if d not in mod-by-id {
        errors.push("module '" + m.id + "': unknown dependency module '" + d + "'")
      } else {
        mod-edges.push((m.id, d))
      }
    }

    let local-fns = mod-fns-map.at(m.id)
    for f in m.fns {
      if type(f.name) == str and f.name.trim() != "" {
        let full-fn = m.id + "::" + f.name
        fn-nodes.push(full-fn)
        for fd in f.deps {
          if fd.contains("::") {
            let parts = fd.split("::")
            let tmod = parts.at(0)
            let tfn = parts.slice(1).join("::")
            if tmod not in mod-by-id {
              errors.push("fn '" + full-fn + "': unknown target module '" + tmod + "' in dep '" + fd + "'")
            } else {
              if tmod != m.id and tmod not in dep-set {
                errors.push("fn '" + full-fn + "': cross-module dep '" + fd + "' missing from module.deps of '" + m.id + "'")
              }
              if tfn not in mod-fns-map.at(tmod) {
                errors.push("fn '" + full-fn + "': unknown target function '" + fd + "'")
              } else {
                fn-edges.push((full-fn, fd))
              }
            }
          } else {
            if fd not in local-fns {
              errors.push("fn '" + full-fn + "': unknown local function dep '" + fd + "'")
            } else {
              fn-edges.push((full-fn, m.id + "::" + fd))
            }
          }
        }
      }
    }
  }

  for r in reqs {
    if r.goal not in goal-map {
      errors.push("req '" + r.id + "': unknown goal '" + r.goal + "'")
    }
    if r.algo != none and r.algo not in algo-map {
      errors.push("req '" + r.id + "': unknown algo '" + r.algo + "'")
    } else if r.algo != none and r.algo in algo-by-id {
      let la = algo-by-id.at(r.algo)
      if r.formula == true and la.formula == false {
        errors.push("req '" + r.id + "': sets formula: true, but linked algo '" + r.algo + "' sets formula: false")
      }
    }
    for eid in r.evidence {
      if eid not in ev-map {
        errors.push("req '" + r.id + "': unknown evidence '" + eid + "'")
      }
    }
    for o in r.owners {
      if o.contains("::") {
        let parts = o.split("::")
        let om = parts.at(0)
        let ofn = parts.slice(1).join("::")
        if om not in mod-by-id {
          errors.push("req '" + r.id + "': unknown owner module '" + om + "'")
        } else if ofn not in mod-fns-map.at(om) {
          errors.push("req '" + r.id + "': unknown owner function '" + o + "'")
        }
      } else if o not in mod-by-id {
        errors.push("req '" + r.id + "': unknown owner module '" + o + "'")
      }
    }
  }

  let todo-edges = ()
  for t in todos {
    for rid in t.reqs {
      if rid not in req-map {
        errors.push("todo '" + t.id + "': unknown req '" + rid + "'")
      }
    }
    for mid in t.modules {
      if mid not in mod-map {
        errors.push("todo '" + t.id + "': unknown module '" + mid + "'")
      }
    }
    for dep in t.deps {
      if dep not in todo-map {
        errors.push("todo '" + t.id + "': unknown dependency todo '" + dep + "'")
      } else {
        todo-edges.push((t.id, dep))
      }
    }
  }

  for p in probes {
    if p.targets.len() == 0 {
      errors.push("probe-run '" + p.id + "': targets must not be empty")
    }
    for tid in p.targets {
      if tid not in req-map and tid not in todo-map {
        errors.push("probe-run '" + p.id + "': target '" + tid + "' is neither a req nor a todo")
      } else if tid in req-by-id and p.tier in VERIFY-TIERS {
        let tr = req-by-id.at(tid)
        if p.tier not in tr.verify_tier {
          errors.push("probe-run '" + p.id + "': tier '" + p.tier + "' is not declared in target req '" + tid + "' verify-tier (" + _join-s(tr.verify_tier, ", ") + ")")
        }
      }
    }
  }

  for d in deltas {
    for eid in d.evidence {
      if eid not in ev-map and eid not in probe-map {
        errors.push("delta '" + d.id + "': unknown evidence/probe '" + eid + "'")
      }
    }
    for tid in d.targets {
      if tid not in global-owner {
        errors.push("delta '" + d.id + "': unknown target '" + tid + "'")
      }
    }
  }

  // 8. Dual DAG (exact SCC members only) + Layer monotonicity + Anti-flat checks
  let mod-dag = kahn-check(modules.map(m => m.id), mod-edges)
  if not mod-dag.acyclic {
    errors.push("module DAG cycle detected involving: " + mod-dag.cycle_nodes.join(", "))
  }

  let fn-dag = kahn-check(fn-nodes, fn-edges)
  if not fn-dag.acyclic {
    errors.push("function call DAG cycle detected involving: " + fn-dag.cycle_nodes.join(", "))
  }

  for m in modules {
    if m.layer in layer-by-id and type(layer-by-id.at(m.layer).rank) == int and layer-by-id.at(m.layer).rank >= 0 {
      let src-rank = layer-by-id.at(m.layer).rank
      if src-rank == 0 and m.deps.len() > 0 {
        errors.push("layer violation: L0 module '" + m.id + "' must have zero efferent deps (has: " + m.deps.join(", ") + ")")
      }
      for d in m.deps {
        if d in mod-by-id and mod-by-id.at(d).layer in layer-by-id and type(layer-by-id.at(mod-by-id.at(d).layer).rank) == int {
          let dst-rank = layer-by-id.at(mod-by-id.at(d).layer).rank
          if src-rank < dst-rank {
            errors.push("upward layer violation: '" + m.id + "' (L" + str(src-rank) + ") depends on '" + d + "' (L" + str(dst-rank) + ")")
          } else if src-rank == dst-rank and src-rank > 0 {
            warnings.push("same-layer coupling: '" + m.id + "' and '" + d + "' both sit in L" + str(src-rank))
          }
        }
      }
    }
  }

  let used-layers = dedup-arr(modules.map(m => m.layer).filter(lid => lid in layer-by-id))
  if modules.len() >= 3 and used-layers.len() < 2 {
    errors.push("anti-flat violation: " + str(modules.len()) + " modules collapsed into " + str(used-layers.len()) + " layer(s)")
  }
  let dir-counts = (:)
  let dir-depths = (:)
  for m in modules {
    let dir = parent-dir(m.path)
    dir-counts.insert(dir, dir-counts.at(dir, default: 0) + 1)
    dir-depths.insert(dir, path-depth(m.path))
  }
  for (dir, cnt) in dir-counts.pairs() {
    let depth = dir-depths.at(dir)
    if depth <= 1 and cnt >= 4 {
      errors.push("anti-flat violation: flat directory '" + dir + "' contains " + str(cnt) + " modules at depth " + str(depth))
    } else if cnt > 6 {
      warnings.push("directory width warning: '" + dir + "' directly contains " + str(cnt) + " modules (> 6)")
    }
  }

  // 9. TODO DAG & mandatory RFC 2119 coverage
  let todo-dag = kahn-check(todos.map(t => t.id), todo-edges)
  if not todo-dag.acyclic {
    errors.push("todo DAG cycle detected involving: " + todo-dag.cycle_nodes.join(", "))
  }

  let mandatory-total = reqs.filter(r => r.rfc in MANDATORY-RFC).len()
  if reqs.len() > 0 and mandatory-total == 0 {
    let has-scope-waiver = deltas.any(d => d.kind == "scope" and d.targets.any(tid => tid in goal-map))
    if not has-scope-waiver {
      errors.push("zero mandatory (MUST/SHALL/REQUIRED) requirements declared; add at least one or justify with #delta(kind: \"scope\", targets: (\"<goal-id>\",))")
    }
  }

  let vcrm = derive-vcrm(reqs)
  let rvtm = derive-rvtm(reqs, todos, probes)
  let metrics = derive-coupling-metrics(modules, reqs)

  let rvtm-by-id = (:)
  for row in rvtm {
    rvtm-by-id.insert(row.req_id, row)
  }

  for row in rvtm {
    let r = req-by-id.at(row.req_id)
    let active-todos = row.todo_statuses.filter(s => s != "dropped")
    if r.binary == true and "live" in r.verify_tier and r.tier_probes.at("live", default: "").trim() == "" {
      errors.push("req '" + r.id + "': binary: true requires a non-empty 'live' probe command")
    }
    if r.formula == true and "fv" in r.verify_tier and r.tier_probes.at("fv", default: "").trim() == "" {
      errors.push("req '" + r.id + "': formula: true requires a non-empty 'fv' probe command")
    }
    if r.rfc in MANDATORY-RFC {
      if r.owners.len() == 0 {
        errors.push("mandatory req '" + r.id + "' (" + r.rfc + "): missing owner module/fn")
      }
      if r.evidence.len() == 0 {
        errors.push("mandatory req '" + r.id + "' (" + r.rfc + "): missing evidence")
      }
      if r.verify_tier.len() == 0 {
        errors.push("mandatory req '" + r.id + "' (" + r.rfc + "): missing probe command")
      } else {
        for vt in r.verify_tier {
          if vt in VERIFY-TIERS and r.tier_probes.at(vt, default: "").trim() == "" {
            errors.push("mandatory req '" + r.id + "' (" + r.rfc + "): missing probe command for verify-tier '" + vt + "'")
          }
        }
      }
      if active-todos.len() == 0 {
        errors.push("mandatory req '" + r.id + "' (" + r.rfc + "): no non-dropped todo covers it")
      }
    }
    // RVTM / VCRM cohesion & scatter diagnostics
    if row.scatter > 2 {
      warnings.push("high requirement scatter: req '" + row.req_id + "' spans " + str(row.scatter) + " modules (" + row.owner_modules.join(", ") + ")")
    }
  }

  for mm in metrics.modules {
    if mm.ce > 4 {
      warnings.push("high efferent coupling: module '" + mm.id + "' has Ce=" + str(mm.ce) + " (> 4)")
    }
    if (mm.intra_edges + mm.inter_edges) > 0 and mm.cohesion < 0.3 {
      warnings.push("low intra-module cohesion: module '" + mm.id + "' cohesion=" + str(mm.cohesion) + " (< 0.3)")
    }
  }

  // 10. Dynamic state checks (phase == sync | post)
  if phase in ("sync", "post") {
    for t in todos {
      if t.status == "verified" {
        for dep in t.deps {
          if dep in todo-by-id and todo-by-id.at(dep).status != "verified" {
            errors.push("sync violation: verified todo '" + t.id + "' has unverified dep '" + dep + "' (" + todo-by-id.at(dep).status + ")")
          }
        }
        if t.reqs.len() > 0 {
          for rid in t.reqs {
            if rid in rvtm-by-id {
              let row = rvtm-by-id.at(rid)
              if row.latest_status != "pass" or not row.cmd_matched {
                errors.push("sync violation: verified todo '" + t.id + "' req '" + rid + "' lacks direct matching passing probe (status=" + row.latest_status + ", matched=" + (if row.cmd_matched { "true" } else { "false" }) + ")")
              }
            }
          }
        } else {
          let tp = latest-probe-for(t.id, probes)
          if tp == none or tp.status != "pass" or tp.cmd.trim() == "" {
            errors.push("sync violation: verified todo '" + t.id + "' has no direct passing probe-run with non-empty cmd")
          }
        }
      }
    }
  }

  // 11. Post delivery closure checks (phase == post)
  if phase == "post" {
    for t in todos {
      if t.status == "blocked" {
        errors.push("post violation: todo '" + t.id + "' is still blocked")
      }
    }
    for row in rvtm {
      let r = req-by-id.at(row.req_id)
      let active-todos = row.todo_statuses.filter(s => s != "dropped")
      if r.rfc in MANDATORY-RFC {
        if row.latest_status != "pass" or not row.cmd_matched {
          errors.push("post violation: mandatory req '" + r.id + "' direct probe status is '" + row.latest_status + "' (matched=" + (if row.cmd_matched { "true" } else { "false" }) + ")")
        }
        for tid in row.todo_ids {
          let ts = todo-by-id.at(tid).status
          if ts != "dropped" and ts != "verified" {
            errors.push("post violation: mandatory req '" + r.id + "' has unverified todo '" + tid + "' (" + ts + ")")
          }
        }
      } else if active-todos.len() > 0 {
        if r.binary == true {
          let live-res = row.tier_results.filter(tr => tr.tier == "live")
          if live-res.len() == 0 or live-res.at(0).status != "pass" or not live-res.at(0).cmd_matched {
            errors.push("post violation: active binary req '" + r.id + "' (binary: true) must pass 'live' verification before closure")
          }
        }
        if r.formula == true {
          let fv-res = row.tier_results.filter(tr => tr.tier == "fv")
          if fv-res.len() == 0 or fv-res.at(0).status != "pass" or not fv-res.at(0).cmd_matched {
            errors.push("post violation: active formula req '" + r.id + "' (formula: true) must pass 'fv' verification before closure")
          }
        }
      }
    }
  }

  let ok = errors.len() == 0 and (not strict or warnings.len() == 0)
  let verified-count = todos.filter(t => t.status == "verified").len()
  let mandatory-pass = rvtm.filter(row => req-by-id.at(row.req_id).rfc in MANDATORY-RFC and row.latest_status == "pass" and row.cmd_matched).len()
  let fv-reqs = reqs.filter(r => "fv" in r.verify_tier).len()
  let live-reqs = reqs.filter(r => "live" in r.verify_tier).len()
  let binary-reqs = reqs.filter(r => r.binary == true).len()
  let formula-reqs = reqs.filter(r => r.formula == true).len()

  (
    report: (
      phase: phase,
      strict: strict,
      ok: ok,
      error_count: errors.len(),
      warning_count: warnings.len(),
      errors: errors,
      warnings: warnings,
      summary: (
        goals: goals.len(),
        evidences: evidences.len(),
        algos: algos.len(),
        layers: layers.len(),
        modules: modules.len(),
        fns: metrics.summary.fn_count,
        reqs: reqs.len(),
        mandatory_reqs: mandatory-total,
        mandatory_pass: mandatory-pass,
        binary_reqs: binary-reqs,
        formula_reqs: formula-reqs,
        fv_reqs: fv-reqs,
        live_reqs: live-reqs,
        todos: todos.len(),
        todos_verified: verified-count,
        probes: probes.len(),
        deltas: deltas.len(),
        module_dag_acyclic: mod-dag.acyclic,
        fn_dag_acyclic: fn-dag.acyclic,
        todo_dag_acyclic: todo-dag.acyclic,
        avg_scatter: metrics.summary.avg_scatter,
        avg_cohesion: metrics.summary.avg_cohesion,
      ),
    ),
    vcrm: vcrm,
    rvtm: rvtm,
    metrics: metrics,
  )
}

// --- Compact visual dashboard & matrix renderers ---

#let render-dashboard(report, metrics) = {
  let badge-col = if report.ok { rgb("#2d6a4f") } else { rgb("#9b2226") }
  let badge-txt = if report.ok { "PASS" } else { "FAIL" }
  let s = report.summary
  block(
    width: 100%,
    stroke: 1pt + badge-col,
    inset: 8pt,
    radius: 3pt,
    fill: badge-col.lighten(93%),
  )[
    #set text(size: 8.5pt)
    #grid(
      columns: (auto, 1fr, auto),
      column-gutter: 8pt,
      align: horizon,
      box(fill: badge-col, inset: (x: 6pt, y: 2pt), radius: 2pt, text(fill: white, weight: "bold", badge-txt)),
      strong("Gate Phase: " + upper(report.phase) + if report.strict { " (STRICT)" } else { "" }),
      raw("errors=" + str(report.error_count) + "  warnings=" + str(report.warning_count)),
    )
    #v(4pt)
    #table(
      columns: (0.9fr, 1fr, 1.1fr, 1.1fr, 0.9fr),
      stroke: 0.4pt + luma(200),
      inset: 4pt,
      fill: white,
      [*Modules / Fns*], [*DAGs (Mod/Fn/Todo)*], [*Mandatory Pass*], [*Verify (FV / Live)*], [*Cohesion / Scatter*],
      raw(str(s.modules) + " / " + str(s.fns)),
      raw(
        (if s.module_dag_acyclic { "OK" } else { "CYCLE" }) + " / "
        + (if s.fn_dag_acyclic { "OK" } else { "CYCLE" }) + " / "
        + (if s.todo_dag_acyclic { "OK" } else { "CYCLE" })
      ),
      raw(str(s.mandatory_pass) + " / " + str(s.mandatory_reqs) + "  (TODOs " + str(s.todos_verified) + "/" + str(s.todos) + ")"),
      raw("fv=" + str(s.fv_reqs) + " (F=" + str(s.formula_reqs) + ")  live=" + str(s.live_reqs) + " (B=" + str(s.binary_reqs) + ")"),
      raw("coh=" + str(s.avg_cohesion) + "  scat=" + str(s.avg_scatter)),
    )
    #if report.errors.len() > 0 {
      v(4pt)
      text(fill: rgb("#9b2226"), weight: "bold", "Errors:")
      for err in report.errors {
        [\u{2022} #err ]
        linebreak()
      }
    }
    #if report.warnings.len() > 0 {
      v(4pt)
      text(fill: rgb("#9c4221"), weight: "bold", "Warnings:")
      for w in report.warnings {
        [\u{2022} #w ]
        linebreak()
      }
    }
  ]
}

#let _surf-tag(b, f) = {
  let parts = ()
  if b == true { parts.push("B") }
  if f == true { parts.push("F") }
  if parts.len() == 0 { "—" } else { _join-s(parts, "+") }
}

#let render-vcrm(vcrm) = {
  set text(size: 7.2pt)
  let mark(b) = if b { strong("X") } else { text(fill: luma(190), ".") }
  table(
    columns: (auto, auto, auto, auto, 14pt, 14pt, 14pt, 14pt, auto, 22pt, 1fr),
    stroke: 0.4pt + luma(205),
    inset: 3.5pt,
    align: (left, left, center, left, center, center, center, center, left, center, left),
    fill: (x, y) => if y == 0 { luma(238) } else if calc.even(y) { luma(249) } else { none },
    table.header([*Req*], [*RFC*], [*Surf*], [*Tier*], [*I*], [*A*], [*D*], [*T*], [*Level*], [*Rev*], [*Declared Probe(s)*]),
    ..vcrm.map(r => (
      raw(r.req_id),
      r.rfc,
      raw(_surf-tag(r.binary, r.formula)),
      raw(_join-s(r.verify_tiers, "+")),
      mark(r.I), mark(r.A), mark(r.D), mark(r.T),
      r.verify_level,
      raw(str(r.probe_rev)),
      raw(r.probe),
    )).flatten(),
  )
}

#let render-rvtm(rvtm) = {
  set text(size: 6.6pt)
  table(
    columns: (auto, auto, auto, 0.85fr, 24pt, 0.75fr, 1.1fr, 1.1fr, auto),
    stroke: 0.4pt + luma(205),
    inset: 3.2pt,
    fill: (x, y) => if y == 0 { luma(238) } else if calc.even(y) { luma(249) } else { none },
    table.header([*Req*], [*RFC*], [*Tier*], [*Owners*], [*Scat*], [*TODOs*], [*Declared (rev)*], [*Executed (rev)*], [*Probe Status*]),
    ..rvtm.map(r => {
      let tier-status-detail = if r.tier_results.len() > 1 {
        _join-s(
          r.tier_results.map(tr => tr.tier + ":" + tr.status + (if tr.probe_id != none { "(" + tr.probe_id + ")" } else { "" })),
          " ",
        )
      } else {
        r.latest_status + (if r.latest_probe_id != none { " (" + r.latest_probe_id + ")" } else { "" })
      }
      (
        raw(r.req_id),
        r.rfc,
        raw(_join-s(r.verify_tiers, "+")),
        raw(_join-s(r.owners, ", ")),
        raw(str(r.scatter)),
        raw(if r.todo_ids.len() > 0 { _join-s(r.todo_ids.zip(r.todo_statuses).map(((i, s)) => i + ":" + s), ", ") } else { "—" }),
        raw(r.declared_cmd + " [r" + str(r.declared_rev) + "]"),
        if r.executed_cmd != none {
          let exec-lbl = if r.tier_results.len() > 1 {
            r.executed_cmd
          } else {
            r.executed_cmd + " [r" + str(r.executed_rev) + "]"
          }
          text(
            fill: if r.cmd_matched { luma(30) } else { rgb("#9b2226") },
            raw(exec-lbl),
          )
        } else { text(fill: luma(140), "—") },
        text(
          fill: if r.latest_status == "pass" { rgb("#2d6a4f") } else if r.latest_status in ("fail", "stale") { rgb("#9b2226") } else { luma(110) },
          raw(tier-status-detail),
        ),
      )
    }).flatten(),
  )
}

#let render-coupling(metrics) = {
  set text(size: 7.8pt)
  table(
    columns: (auto, auto, 1fr, auto, auto, auto, auto, auto),
    stroke: 0.4pt + luma(205),
    inset: 4pt,
    align: (left, center, left, right, right, right, right, right),
    fill: (x, y) => if y == 0 { luma(238) } else if calc.even(y) { luma(249) } else { none },
    table.header([*Module*], [*Layer*], [*Path*], [*Ca*], [*Ce*], [*I*], [*Reqs*], [*Cohesion*]),
    ..metrics.modules.map(m => (
      raw(m.id),
      raw(m.layer),
      raw(m.path),
      raw(str(m.ca)),
      raw(str(m.ce)),
      raw(str(m.instability)),
      raw(str(m.req_count)),
      raw(str(m.cohesion)),
    )).flatten(),
  )
}
