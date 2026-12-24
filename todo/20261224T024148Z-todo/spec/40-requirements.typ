#set par(leading:0.33em)
#set block(spacing:3pt)
#import "../lib/schema.typ": req
= 逐项验收契约
`node state/recount.mjs` 与 `bash state/drift.sh` 在本计划目录执行。其余从仓库根执行，`qa/run` 是现有入口，新用例须在 `qa/manifest.json`、`qa/fv` 和 `qa/live` 实现及登记。FV 用 Z3 或穷尽有限域，核对实现与独立规格并加入反例。Live 运行真实 Pi 和真实工具，拒绝仅靠 mock 或空样本通过。阈值由命令退出码强制执行。
#let check(i,a,o,e,s,k,dual:false,bin:true,local:false)=req(id:i,goal:"G1",rfc:"MUST",algo:a,owners:o,evidence:e,statement:s,
 binary:bin,formula:dual,verify-level:"system",probe-rev:1,
 verify-method:if dual {("A","T")} else {("I","T")},
 verify-tier:if dual {("fv","live")} else {("live",)},
 probes:if dual {(fv:"bash qa/run fv "+k,live:"bash qa/run live "+k)} else {(:)},
 probe:if dual {""} else if local {k} else {"bash qa/run live "+k})
#check("R00","A1",("ctx",),("B1","B3","B5","B6"),"复核原报告与全部原始文件，固定 42 会话、2,516 轮、5 次拒绝、25 锚点、509 编辑及两层缺失差异。数据不全或计数不符须失败。","node state/recount.mjs",local:true,bin:false)
#check("R01","A1",("inc::resolveReceipt","ctx::collectTurnFacts"),("O1","B3","C2"),"按 A1 对空、单、多、嵌套、已部分执行、伪造正文、丢失与重复 ID 分类。实测宿主截断对有副作用的计数工具调用次数为零。任一未知项绝不判全批未执行。","receipt",dual:true)
#check("R02","A2",("inc::stepIncident","epoch::evaluateNlWrapup"),("C1","C2","B3"),"穷尽连续截断、缺参、纯正文与用户事件。验证长度分流、饱和去重、一次额外续轮上限。真实宿主自然续轮保留，legacy 旧断言逐项通过。","incident",dual:true)
#check("R03","A3",("wire::formatHint","inc::chooseAction"),("P1","O2","B4"),"校验第 3 页全部文本及预算边界，多字节、控制符、跨行、伪造指令均不得注入。序列化后提示完整，普通轮新增 0 B，同轮最多一条。","wire",dual:true)
#check("R04","A4",("inc::updateProgress","ctx::handleTurnEnd"),("B4","B6","C5"),"验证重复失败与进展重置、截止优先、强制停止状态与外部继续互不覆盖。重播五条具名轨迹，只有预算标记或高注释率时不得阻断或强制加轮。","progress",dual:true)
#check("R05","A1",("adm::admitMixedToolBlocks","cm::fitContentAndCodemodeSummary"),("C4","B5","B6"),"以真实落盘、超时及混排结果验证第 2 页两例。已有唯一授权结果时零追加查询，明确抑制或授权不明时零透传。无重复指针、错误偏移、跨会话读取、丢失图像、错误镜像或遗漏失败标志。","facts")
#pagebreak()
== 兼容性与灰度
#check("R06","A2",("ctx::handleTurnEnd","epoch::planFailedTurnEdit"),("C2","C3","O1"),"影子与旧版投影字节相同。历史编辑默认关闭。五条截断均保持原块。实测有无签名、force、来源冲突、切换分支、重启和重复草稿。不能破坏调用配对或污染下一轮估计。","projection2")
#check("R07","A1",("ctx::handleToolResult",),("B6","C5","C6"),"独立集成夹具实际加载适配器、离线镜像、发布与候选 gate。验证空返回只读透传的正反例。仅警告且策略允许的良性输入只执行一次，混合错误保持拒绝。缺包只发布已证实的环境事实，不能重复提示或自动安装。","adapter")
#check("R08","A3",("ctx","api"),("B2","C4","B5"),"按第 1、4 页强制时间、空间、双 SNR、缓存、正确性与恢复目标，报告逐组配对数据、输入字节、模型用量和失败分母。缺对照或只回放历史不能通过。","paired")
#check("R09","A2",("ctx","api"),("C1","C4","O1"),"执行 bun run check、基线全套及新测试，在打包产物和两个 TS 入口验证 Pi 1.10.0 及当前锁定宿主。检查严格双 DAG、负例、旧 API、配置回退、无新增运行时依赖与导出。","compat")
#check("R10","A2",("api",),("C4",),"按 TypeScript 声明和直连边完整比对目标图。故意变异一条边须产生差异，实际目标零漂移。","bash state/drift.sh",local:true,bin:false)
#check("R11","A4",("inc","ctx"),("B2","B3","B4","C5"),"流式观测仅记录增量长度、重复窗口和时间，禁止持久化正文。真实流测试缺增量、合法重复、编码分片和取消，缺能力时零自动早停。各预算变体单独报告，禁止静默改默认值。","observe")
