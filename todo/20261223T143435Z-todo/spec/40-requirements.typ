#import "../lib/schema.typ": req
= 验收契约
每条 MUST 独立验收。除 `bash evidence/drift.sh` 在计划目录运行，其余命令均从仓库根执行。`qa/run` 是首项任务要建设的入口，当前没有用这些命令声明通过。FV 证明决策逻辑，Live 检查工具、宿主及真实文件。编号直接用于探针目标。
#let dual(id,g,a,o,e,s,k,b:true) = req(id:id,goal:g,algo:a,rfc:"MUST",owners:o,evidence:e,statement:s,
 binary:b,formula:true,verify-method:("A","T"),verify-level:"system",verify-tier:("fv","live"),
 probes:(fv:"bash qa/run fv "+k,live:"bash qa/run live "+k),probe-rev:1)
#let live(id,g,a,o,e,s,k,b:true) = req(id:id,goal:g,algo:a,rfc:"MUST",owners:o,evidence:e,statement:s,
 binary:b,formula:false,verify-method:("I","T"),verify-level:"system",verify-tier:("live",),probe:"bash qa/run live "+k,probe-rev:1)
#live("R01","G-REL","A-G",("api",),("B-0","C-S","O-PI"),"锁定基线、环境和有效验收清单。检查空样本、缺工具、错误提交、缺少产物或跳过必跑项均非零退出。","harness")
#dual("R02","G-DATA","A-IO",("io::atomicSpillBytes","io::enforceSessionQuota"),("C-IO","O-FS","B-D"),"临时写、发布、登记或配额失败时保留原文。独占写不覆盖既有文件，活跃指针零误删。并发同名仅一份首次发布。","commit")
#live("R03","G-DATA","A-IO",("io::openOwnedSpill","io::encodeRestore"),("C-IO","O-FS","B-D"),"所有自动读取须有会话归属、允许根和同句柄校验。新目录及文件仅用户可访问。展示与宿主路径分离，恢复参数按字面值处理。","access")
#dual("R04","G-DATA","A-FIT",("adm::allocateRuns","txt::clipScalar"),("C-B","B-D","P-UTF"),"单文本、混排、变换和解引用共用编码预算。零份额不输出正文，成功路径最终 joined 字节不超限，合法输入不引入孤立代理项。","fit")
#dual("R05","G-DATA","A-FIT",("ctx::handleToolResult","cm::fitContentAndCodemodeSummary"),("B-D","B-P","C-CM","O-PI"),"两种加载顺序、单独加载及嵌套调用均保持非文本数据和相邻关系。结构化镜像与最终视图相符，摘要仅出现一次，超长路径或空间不足时原内容可恢复。","mixed")
#pagebreak()
== 投影与脚本入口
#dual("R06","G-DATA","A-E",("ctx::reconstructBranchTokens","tel::updateRhoEwma"),("C-T","O-PI","B-P"),"压缩、树切换、模型改变、排队输入、错误及取消均隔离采样。相同投影仅计一次，纯图片纳入占用。无有效观测保持统计量。","projection")
#dual("R07","G-DATA","A-E",("epoch::selectEpochActions","epoch::eligibleHistory"),("C-E","C-T","O-PI"),"强保护用户、原始签名和调用骨架。编辑以当前投影和唯一持久 ID 为准，扣锚计算净收益，不足则零编辑并清理本次产物。","epoch")
#live("R08","G-DATA","A-E",("epoch::buildStateAnchor","epoch::extractConfirmedWrites"),("C-E","B-P","O-PI"),"同一调用只消费一次。写入需同名与成功证据，短路、管道、参数子串及缺失归属只能列为提及。锚不传播无效指针和敏感参数。","anchor")
#dual("R09","G-DATA","A-E",("epoch::evaluateNlWrapup","ctx::handleTurnEnd"),("C-E","C-T","O-PI"),"同一截断事件最多追加一次恢复，新用户请求可再次恢复。无期限无提示，显式期限只提示一次，保留其他扩展已要求的继续和草稿。","recovery",b:false)
#dual("R10","G-RUN","A-C",("cm::parseScriptHeader","ff::handleCodemodeHooks"),("C-CM","O-CM","B-W"),"保留 Pi 首行语义、非限额字段和正文本身。非法配置显式报错，不把被宿主拒绝的输入修成可执行。有效上限在最终执行前生效。","options")
#pagebreak()
== 终态与运行环境
#dual("R11","G-RUN","A-C",("cm::detectCodemodeTimeoutText","cm::formatCodemodeSummaryInternal"),("C-CM","B-W","O-CM"),"排队、零调用、失败和取消分别记账，未证实的限额不填默认值。溢出调用可从指针无损读回或明确标记未归档，不能静默假报完整。","summary")
#dual("R12","G-RUN","A-R",("risk::recordChunkInterval","risk::computePhiSuspicion"),("C-W","B-W"),"预测无副作用。空窗、首次、填满、回绕及时间回拨均保持计数、槽和统计一致，单步更新有界。","ring",b:false)
#dual("R13","G-RUN","A-R",("risk::evaluateSurvivalState","risk::updateFamilyQuantile"),("B-W","P-LOSS","P-PHI","O-W"),"区分活跃、静默与硬限。连续进展默认不因时长单独终止，保留旧策略显式迁移路径。移除缺少统计依据的 p95 承诺，分族报告误杀。","risk")
#dual("R14","G-RUN","A-R",("proc::wrapBashOperations","proc::formatTimeoutReceipt"),("B-W","C-W","O-W"),"每次执行只提交一个终态。真实超时单回执，普通 124 与取消无超时回执。字节环、解码尾部与落盘截断分别计量，零遗留进程、监听器和定时器。","process")
#live("R15","G-RUN","A-R",("ff::failFastPlugin","ff::emitLivenessNotice"),("C-F","O-PI","B-W"),"真实 Pi 注册成功或产生可观测降级。会话和并发调用相互隔离，工具与用户 Bash 采用已声明的配置优先级，状态显示异常不影响终止。","host")
#pagebreak()
== 工程交付
#dual("R16","G-REL","A-G",("api",),("B-G","C-R","P-SCC","O-TS"),"源文件和具名调用图精确识别环成员，分类每条间接边，禁止重复、未解析内部边、同层及向上依赖。真图和故意变异的反例均需核对。","graphs",b:false)
#req(id:"R17",goal:"G-REL",algo:"A-G",rfc:"MUST",owners:("api",),evidence:("B-G","C-R","O-TS"),
 statement:"对实际 TypeScript 声明与目标模块、函数及可解析调用逐项对照。差异非空须失败并打印双侧明细。",
 binary:false,formula:false,verify-method:("I","T"),verify-tier:("live",),verify-level:"system",probe:"bash evidence/drift.sh",probe-rev:1)
#live("R18","G-REL","A-G",("api","ff"),("B-0","C-S","C-R","O-PI"),"从实际 tarball 验证原符号、声明、Pi 两个 TS 入口、最低承诺及锁定宿主、Node 22 与 Bun。发布使用同一已验包，不发布计划或日志。","package")
#live("R19","G-DATA","A-FIT",("adm::admitToolOutput","epoch::selectEpochActions"),("B-0","B-P","C-S"),"执行三项目标全部资源与信号预算，记录各组样本、原套件、完整落盘、历史扫描、延迟和扩展关闭对照，禁止混池掩盖分组回退。","budgets")
#live("R20","G-REL","A-G",("api",),("C-S","B-0"),"在隔离副本执行基线已有 14 个文件的 57 项回归、当前完整检查及真实工具冒烟。行为变更保留原断言差异与批准的替代契约，禁止静默删测。","baseline")
