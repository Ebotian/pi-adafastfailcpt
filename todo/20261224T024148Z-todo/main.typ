// L3: Root entry point for an ebt-basic-goal Typst >= 0.15 project.
// Emits static metadata from spec/* and state/*, then runs ONE #context pass
// to derive <check-report>, <vcrm>, <rvtm>, and <metrics> and render live views.

#import "lib/checks.typ": evaluate-all, render-dashboard, render-vcrm, render-rvtm, render-coupling

#set document(title: "pi-adafastfailcpt · 面向模型的工具改进计划")
#set page(paper: "a4", numbering:"1 / 1", margin: (x: 16mm, y: 16mm))
#set text(font: "Noto Sans CJK SC", size: 9pt)
#show raw: set text(font: ("DejaVu Sans Mono", "Noto Sans Mono CJK SC"), size: 6.6pt)
#set par(leading:0.57em)
#set heading(numbering: "1.1")
#show heading: set text(fill:rgb("#173952"))
#show heading.where(level:1): set text(size:14pt)
#show heading.where(level:2): set text(size:10.5pt)
#set page(footer: context [
  #set text(size:7.6pt,fill:luma(95))
  pi-adafastfailcpt  /  模型交互改进计划   ·   #upper(sys.inputs.at("phase", default:"pre"))
  #h(1fr)#counter(page).display("1 / 1",both:true)
])

#let phase = sys.inputs.at("phase", default: "pre")
#let strict = sys.inputs.at("strict", default: "false") == "true"

#set text(size:10.5pt)
#set par(leading:0.73em)
#show raw: set text(size:7.7pt)
#include "spec/00-goal.typ"
#pagebreak()
#include "spec/01-actions.typ"
#pagebreak()
#include "spec/02-wire.typ"
#pagebreak()
#include "spec/03-rollout.typ"
#pagebreak()
#set text(size:9pt)
#set par(leading:0.57em)
#show raw: set text(size:6.6pt)
#include "spec/10-evidence.typ"
#pagebreak()
#include "spec/20-algorithm.typ"
#pagebreak()
#include "spec/40-requirements.typ"
#pagebreak()
#include "state/todo.typ"
#pagebreak()
#include "state/probes.typ"
#include "state/changelog.typ"
#pagebreak()
= 静态检查与验收矩阵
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
    == 模块耦合与内聚
    #render-coupling(res.metrics)
    #pagebreak()
    == RVTM · 按需求追踪责任、任务与实测
    #set text(size:8pt)
    #table(columns:(auto,1.38fr,0.66fr,1.35fr,1.25fr),stroke:0.4pt+luma(205),inset:5pt,
      fill:(_,y)=>if y==0 {rgb("#e9eff6")},
      table.header([*需求*],[*责任位置*],[*任务*],[*声明与版本*],[*执行与状态*]),
      ..res.rvtm.map(r=>(
        raw(r.req_id),
        r.owners.map(x=>raw(x)).join(linebreak()),
        r.todo_ids.zip(r.todo_statuses).map(((i,s))=>[ #i #linebreak() #s ]).join(linebreak()),
        [#raw(r.declared_cmd) #linebreak() rev #r.declared_rev],
        [#if r.executed_cmd!=none {raw(r.executed_cmd);linebreak();[rev #r.executed_rev]; linebreak()}
          #for t in r.tier_results [#t.tier · #t.status #if t.probe_id!=none {t.probe_id} #linebreak()]],
      )).flatten())
    已执行记录必须命中需求编号、层级、命令与版本。实施前的目标差异记录在 PR1。各层级独立重测，未运行项不计通过。
  ]
}

#pagebreak()

#include "spec/30-topology.typ"
