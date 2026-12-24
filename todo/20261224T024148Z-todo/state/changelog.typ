#import "../lib/schema.typ": delta
= 实施边界
已完成 `T0`–`T9` 全部实施与 `R00`–`R11` 全量实测闭环（14 个模块、178 个函数，AST 漂移为 0），并通过 `bash state/gate.sh post report.pdf` 生成归档报告 `report.pdf`。

== 首个合并请求与最终核验

用 `qa/live/receipt.mjs`、`qa/live/incident.mjs`、`qa/live/wire.mjs`、`qa/live/progress.mjs`、`qa/live/facts.mjs`、`qa/live/projection2.mjs`、`qa/live/observe.mjs`、`qa/live/compat.mjs` 与 `qa/live/paired.mjs` 完成全套 FV/Live 实测，以及既有 12 个 `fv` 与 19 个 `live` 用例、`bun run check` 回归验证。

*运行开关*　默认保持 `assistMode: "legacy"`、`experimentalFoldTruncatedThinking: false` 与 `streamObserve: false`；`shadow` 投影与 0.3.0 逐字节一致。

*下游适配说明（R07）*　已实测对照已发布版 `codemode@af02a55`（良性 `W203` 仍拒）与候选 `~/codemode`（放行良性 `W203`/`W204` 并拒绝混合 `E+W`），并在隔离夹具中验证真实 `harbor_bridge.ts` 加载与空返回只读透传。
