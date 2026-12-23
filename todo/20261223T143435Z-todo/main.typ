// L3: Root entry point for an ebt-basic-goal Typst >= 0.15 project.
// Emits static metadata from spec/* and state/*, then runs ONE #context pass
// to derive <check-report>, <vcrm>, <rvtm>, and <metrics> and render live views.

#import "lib/checks.typ": evaluate-all, render-dashboard, render-vcrm, render-rvtm, render-coupling

#set document(title: "pi-adafastfailcpt 系统审查与改进计划")
#set page(paper: "a4", numbering: "1 / 1", margin: (x: 16mm, y: 16mm))
#set text(font: "Noto Sans CJK SC", size: 9pt)
#show raw: set text(font: ("DejaVu Sans Mono", "Noto Sans Mono CJK SC"), size: 6.7pt)
#set heading(numbering: "1.1")

#let phase = sys.inputs.at("phase", default: "pre")
#let strict = sys.inputs.at("strict", default: "false") == "true"

#align(center)[
  #text(size: 16pt, weight: "bold")[pi-adafastfailcpt 0.2.0 · 审查及改进计划]
  #v(2pt)
  #text(size: 8.5pt, fill: luma(90))[Schema: `ebt-basic-goal` · Engine: `Typst >= 0.15` (`typst eval --in`)]
]
#v(6pt)

#include "spec/review.typ"

// The tables below are derived from the declarations.
= Verification Dashboard & Derived Matrices

#context {
  let goals = query(<goal>).map(m => m.value)
  let evidences = query(<evidence>).map(m => m.value)
  let algos = query(<algo>).map(m => m.value)
  let layers = query(<layer>).map(m => m.value)
  let modules = query(<module>).map(m => m.value)
  let reqs = query(<req>).map(m => m.value)
  let todos = query(<todo>).map(m => m.value)
  let probes = query(<probe-run>).map(m => m.value)
  let deltas = query(<delta>).map(m => m.value)

  let res = evaluate-all(
    phase: phase,
    strict: strict,
    goals: goals,
    evidences: evidences,
    algos: algos,
    layers: layers,
    modules: modules,
    reqs: reqs,
    todos: todos,
    probes: probes,
    deltas: deltas,
  )

  // Emit labels directly on metadata(...) inside #context (Typst 0.15 requirement).
  [
    #metadata(res.report) <check-report>
    #metadata(res.vcrm) <vcrm>
    #metadata(res.rvtm) <rvtm>
    #metadata(res.metrics) <metrics>
    #render-dashboard(res.report, res.metrics)
    == VCRM (Verification Cross-Reference Matrix — IADT)
    #render-vcrm(res.vcrm)
    == RVTM (Requirements Verification Traceability Matrix)
    #render-rvtm(res.rvtm)
    == Coupling & Cohesion Diagnostics
    #render-coupling(res.metrics)
  ]
}

#pagebreak()

// L1: Low-frequency specification layer
#include "spec/00-goal.typ"
#pagebreak()
#include "spec/10-evidence.typ"
#pagebreak()
#include "spec/20-algorithm.typ"
#pagebreak()
#include "spec/30-topology.typ"
#pagebreak()
#include "spec/40-requirements.typ"
#pagebreak()
#include "spec/execution.typ"

#pagebreak()

// L2: High-frequency dynamic execution state layer
#include "state/todo.typ"
#include "state/probes.typ"
#include "state/changelog.typ"
