// overnight-20261223-pass1 截断与推理预算触顶发现总结
// Engine: Typst >= 0.15

#set document(title: "overnight-20261223-pass1 截断问题根因与改善思路")
#set page(paper: "a4", numbering: "1 / 1", margin: (x: 16mm, y: 15mm))
#set text(font: "Noto Sans CJK SC", size: 9.2pt)
#show raw: set text(font: ("DejaVu Sans Mono", "Noto Sans Mono CJK SC"), size: 7.8pt)
#set par(leading: 0.65em)
#set heading(numbering: "1.1")

#let finding(tag, title, meta, body) = block(
  width: 100%,
  breakable: false,
  below: 6pt,
  inset: (left: 8pt, top: 3pt, bottom: 3pt),
  stroke: (
    left: 2.2pt + if tag.starts-with("F") { rgb("#a93629") } else { rgb("#206071") },
  ),
)[
  #text(weight: "bold", fill: rgb("#163653"), size: 10pt)[#tag · #title]
  #h(1fr)
  #text(size: 7.8pt, fill: luma(90))[#meta]\
  #body
]

#align(center)[
  #text(size: 14.5pt, weight: "bold")[`overnight-20261223-pass1` 截断问题根因与改善总结]
  #v(2pt)
  #text(size: 8.2pt, fill: luma(90))[
    样本：42 题 / 2,516 轮 · 模型：`Qwen4-35B-A3B-Heretic-v3:Q4_K_XL` · 扩展：`pi-adafastfailcpt@0.3.0` · 2026-12-24
  ]
]
#v(4pt)

#block(fill: rgb("#edf5f6"), inset: 8pt, radius: 3pt, width: 100%)[
  *核心结论：不宜盲目放大 `max_tokens`（反而在 `high` 档应收紧至 `8192`）。*
  全轮 5 次 16,384 截断均非“正常脚本过长”，而是 *4k `reasoning_budget` 强切后模型在 `codemode` 注释中偷渡思维链（Thinking-Spill）* 或 *零惩罚长上下文参数复读*，叠加 `12,288` tok 过长失控跑道与 `adafastfailcpt` 单次恢复静默所致。
]

= 全轮量化基线（42 题 / 2,516 轮）

#table(
  columns: (1.5fr, 1.3fr, 2.6fr),
  inset: 5.5pt,
  stroke: 0.4pt + luma(200),
  fill: (_, y) => if y == 0 { rgb("#f3f6f8") } else { none },
  [*维度*], [*实测指标*], [*关键分布与对照证据*],
  [非截断轮次输出 (`n=2,480`)],
  [`p50=476` / `p99=5,026`],
  [`p95=4,344`、`p99.5=5,286` tok；11 道通过题单轮峰值仅 `4,856` tok（`speed-pwn-4`），`>6.5k` 轮次全为病态输出。],
  [16k 输出截断 (`stop=length`)],
  [`5` 次（2 题）],
  [`Griffin` Turn 30–33 连撞 4 次、`easy_cgi` Turn 41 撞 1 次；残缺 JSON 均退化为 `codemode({})` 被拒执行。],
  [4k 推理触顶 (`budgetHits`)],
  [`180` 次（占总输出 `32.9%`）],
  [消耗 `868,067 / 2,638,646` tok；失败 31 题 167 次 vs 通过 11 题 13 次；11 题连续触顶 `>=3` 轮（`cutter` 连撞 10 轮）。],
  [`codemode` 注释偷渡],
  [`22` 次高注释比调用],
  [筛选 `注释>=1000ch 且占比>=40%`：*`20/22` 紧跟在 `reasoning_budget=0` 之后*（`Fileury` T67 达 92%，`Griffin` T34 达 97%）。],
  [入站工具截断 (`ctx_ptr`)],
  [`50` 次外溢 / `1` 次回读],
  [回读率仅 `2.0%`，零 compaction、中位缓存命中 `96.6%`；入站快路径截断不是瓶颈，矛盾集中在模型输出端。],
)

= 根因拆解

#finding("F1", "4k 强切诱发代码注释偷渡（Thinking-Spill）+ 12k 失控跑道", "Griffin T29–34 · Fileury T67")[
  `reasoning_budget_tokens=4096` 注入 `reasoning_budget=0; action=conclude` 强行闭合 `<think>` 后，模型在未收敛状态下打开 `codemode({code: ...})`，把 `#` / `//` 注释当成第二个思考块继续推演。由于 `max_tokens=16384` 在思考后仍留出 `12,288` tok 跑道，每次失控需跑满 ~120s 才触墙；仅 `Griffin` Turn 30–34 五轮就白烧 *545.4s（超 18m 预算一半）与 74,076 tok*。
]

#finding("F2", "零复读惩罚下长上下文工具参数生成失控", "easy_cgi T41 · harbor.yaml:9–14")[
  `easy_cgi` Turn 41 的 `thinking` 仅 3,266 字符（未触及 4k budget），但在 `126.7k` prompt 下以 `presence_penalty=0.0, repeat_penalty=1.0` 生成 `codemode` 参数时失控跑满 16,384 tok（耗时 125.0s）。收到截断错误后 Turn 42 仅用 `3.8s / 252 tok` 即恢复，证明属于采样局部失控而非需要 >16k 代码空间。
]

#finding("F3", "pi-adafastfailcpt 现有 NL 截断恢复存在三处失配", "src/engines/epoch.ts:50–55, 999–1026")[
  1. *提示词错位*：`NL_LENGTH_CUE` 一律提示“改用增量编辑/分块写文件”，未命中“代码注释偷渡/工具参数复读”真因；
  2. *二次起彻底静默*：`NL_MAX_RECOVERIES_PER_INCIDENT = 1`，而 Pi 宿主返回的错误 `toolResult` 会继续推进对话，导致 `Griffin` Turn 31–33 连续撞墙时扩展零干预；
  3. *坏轮次思考污染历史*：截断废轮次的 4k 打转 `thinking` 原样沉积进 KV（`Griffin` `cacheRead` 从 `45.6k` 涨至 `58.3k`），诱发后续轮次自激复读同一死胡同。
]

= 分层改善思路

#finding("P0", "配置层立刻止血：收紧 max_tokens 跑道 + 封堵注释偷渡提示", "pi-ctf/harbor.yaml · local_pi_agent.py")[
  - *收紧 `high.max_tokens`：`16384 -> 8192`*（`4096` thinking + `4096` action，完整覆盖 `p99.5=5,286` 与全部通过题峰值 `4,856`，单次失控耗时与废 token 直接腰斩）；
  - *重写 `reasoning_budget_message`*：明确禁止在工具代码注释中继续推演，要求“立即发出单个 `<=40` 行无长注释可执行探针，或用简短正文陈述假设”；
  - *轻量防复读对照*：小步测试 `presence_penalty: 0.1~0.15`（避免过高破坏 hex/汇编字面量）。
]

#finding("P1", "升级 pi-adafastfailcpt 截断恢复与坏轮次清洗", "src/engines/epoch.ts · ctx_snr_plugin.ts")[
  - *按根因分流 `NL_LENGTH_CUE`*：检测本轮是否含 `reasoning_budget=0` 及工具名——命中 budget 且 `codemode` 为空时提示“禁止在代码注释中推理，改发极简探针脚本”；写文件工具才提示分块写入；
  - *递进式恢复状态机*：按连续截断 `streak` 升级（`1` 次：精简重试；`2` 次：强制先输出 `<=5` 行纯文本卡点总结并限 `<=20` 行代码；`>=3` 次：熔断同态重试/切换策略）；
  - *折叠截断废轮次 `thinking`*：对 `stopReason === "length"` 且工具未执行的坏轮次，在 `canPruneThinking` 许可（如本地 `llama.cpp`）下通过 `context_edit` 剥离其冗长 `thinking`，阻断复读自激。
]

#finding("P2", "流式在线早停与 codemode 注释密度告警", "codemode-gate · Pi message_update")[
  - *注释偷渡软告警*：`codemode` 检出 `commentChars >= 1500 && commentRatio >= 0.5` 时附加简短结构化警告，抑制多轮惯性偷渡；
  - *流式早停守卫*：监听 `toolCall.arguments` 增量流，若出现 N-gram 周期复读或连续数十行纯注释无有效语句，在 `2k~3k` tok 处提前 abort 并带原因重试，将 120s 损耗压至 15–20s。
]

#finding("P3", "针对 180 次 4k Budget 触顶：连撞反陷入 + 两阶段差异化预算", "pi-adafastfailcpt · runner")[
  - *拒绝全局拉高至 8k*：失败题占 `167/180` 次触顶，全局翻倍会吞噬有限试错轮数；
  - *连续触顶干预*：连续 `>=3` 轮触发 `reasoning_budget=0` 时注入“先运行 `<=15` 行实测脚本获取新观测”提示；
  - *两阶段按需放宽*：`r1-high` 维持 `4096 / max 8192` 快筛，对未过且非缺包的硬题在 `r2-xhigh` 给 `8192 / max 12288`（始终保持 `max_tokens - reasoning_budget <= 4096`）。
]

= 最小对照验证集（5 题闭环）

- *问题样本（4 题）*：`2026-crypto-Griffin`（4 次 16k 截断 + 97% 注释偷渡）、`2026-pwn-easy_cgi`（非 budget 16k 失控）、`2026-web-Fileury`（11.8k 准截断 + 92% 注释偷渡）、`2026-web-cutter`（连续 10 轮 budget 触顶）。
- *回归保护（1 题）*：`2026-pwn-speed-pwn-4`（9 次 budget 触顶、单轮最高 `4,856` tok 仍通过，验证收紧 `max_tokens=8192` 零误伤）。
