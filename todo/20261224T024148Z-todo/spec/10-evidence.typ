#import "../lib/schema.typ": evidence
#let ev(id,k,src,msg,m:(:)) = evidence(id:id,goals:("G1",),kind:k,source:src,summary:msg,metrics:m)
= 实测口径与依据
`~/.cache/agy-tmp/overnight-20261223-pass1-report.html` 第 247 行内嵌 DATA。
`~/pi-ctf/jobs/overnight-20261223-pass1/state.jsonl` 指向每题 session 及 agent 目录。
`../20261224-truncation-findings.typ` 的 F1–F3、P0–P3 作为假设逐项复核。以下轮号按 session 中 assistant 从 1 起算。
#ev("B1","probe","state/recount.mjs · 42 份 session × trajectory.json × pi.txt",
 "42/60 已测，11 通过。按 pi_event_id、stop_reason、completion_tokens 核对 2,508 个 agent 步，另外 8 个中止轮仅在 session 计入。pi.txt 有 2,482 个 turn_end。2,600 个调用与 2,596 个结果不能按位置 zip。",
 m:(turns:2516,output:2638646,aborted:31,toolUse:2469,stop:11,length:5))
#ev("B2","probe","state/recount.mjs · 清洁分布与同轮标记",
 "去掉 31 个 aborted 和 5 个 length，用最近秩得 2,480 轮。通过会话峰值 4,856。未截断但超 8,192 的有两轮。180 轮出现字面预算标记，其中 13 轮属通过会话，3 轮为中止。868,067 是这些轮的总输出，不能视为可节省的推理量。",
 m:(p50:475,p95:4343,p99:5026,p995:5286,max:11837))
#ev("B3","probe","state/recount.mjs · 截断、注释与执行状态",
 "5 次 length 的 codemode 参数均为空，均有宿主未执行回执，且 pi.txt 均有 start/end。4 次含预算标记。Griffin T30–34 共 74,076 token，按 message.durationMs 合计 545.13 s。easy_cgi T41 为 124.865 s，T42 为 252 token。截断丢失的参数无法还原，注释外溢及采样复读均未证实。",
 m:(lengthOutput:81920,cues:2,fieldTag:5,streamUpdates:0))
#ev("B4","probe","state/recount.mjs · 启发式的边界",
 "以 JS 字符串长度计，整行去前导空白后以 # 或 // 开头，累计原行长度不含 LF。≥1000 且占比 ≥40% 共 22 次，20 次同轮有标记。≥1500 且 ≥50% 为 16 次。此法会误计字符串、嵌套语言与数据。11 个会话连续触顶至少 3 次，其中 1 个通过。非错误回执也不保证真实进展。")
#ev("B5","probe","state/recount.mjs · HTML 生成器 build-overnight-report.ts 272–278、322–323",
 "原生 compaction 为零。生成器只在 custom 中找 anchor，漏计 custom_message。18 会话有 509 条编辑，全部指向 toolResult。首次行解析得 50 个唯一路径，仅 1 个被同会话后续参数原样引用，不能据此断定成功回读或信息无用。",
 m:(anchors:25,cacheMedianPct:96.55,maxPromptReported:174720))
#ev("B6","probe","state/recount.mjs · 门控、环境、期限",
 "175 个 isError 结果。首行 JSON 与 blocked 联合确认 W203 60、W204 19、E004 25、E101 19、E106 25。W 所在轮合计输出 47,052 token，混有其它有效工作。缺包为文本命中，36 次提及，需实机核验。31 条期限提示的直接后继为 23 toolUse、8 aborted，不能据此归因失败。")
#pagebreak()
== 代码与外部契约
#ev("C1","code","src/engines/epoch.ts 49–60、330–349、933–1031、1717–1788",
 "空参检测使用工具白名单。evaluateNlWrapup 在同事件第一次 length 请求继续，统一建议增量写。用 Bun 调用本仓函数连续输入四次空 codemode 长度停止，返回 true/false/false/false。期限优先，不能把恢复次数直接提高到三次。")
#ev("C2","code","src/extensions/ctx_snr_plugin.ts 64–97、585–663、712–750、828–997",
 "turn_end 类型未声明持久 ID 和完整回执，现用投影签名只保护遥测。自然续轮与外部 continue 必须保留。排队输入、树切换、模型选择均需隔离。tests/nl_wrapup_plugin.test.ts 136 及 qa/{fv,live}/recovery.mjs 的旧契约保留给 legacy。")
#ev("C3","code","src/engines/epoch.ts 1036–1083、1199–1240 · src/estimators/telemetry.ts 156–179",
 "正常路径检查来源、兼容性及块级字段，force 分支先返回。五轮均为 openai-completions，thinkingSignature 字段值均为 reasoning_content，未开启强制时命中现有保护。字段名不证明密码学签名或 KV 实际回放。")
#ev("C4","code","src/engines/admission.ts 420–454、518–602、867–908 · scripts/check_dag.ts 17–90",
 "保留变换预览、混合块和落盘预算。check:dag 实测 12 文件、24 导入边，167 函数、255 边，无环。旧计划 drift.sh 实测匹配。新增文件须同时登记 EXPECTED_RULES 和间接调用分类。")
#ev("C5","code","相邻仓 pi-ctf · extensions/core/harbor_bridge.ts 85–157、agent/local_pi_agent.py 168–195、1882–1889",
 "适配器注入期限与容器路径。harbor.yaml 及试次配置 high 为 4096/16384，工具模式 only。runner 过滤 message_update，无法用存档确定早停时刻。上游 tool_hints.ts 389–428 已能提示空返回与引号，必须避免重复。")
#ev("C6","code","相邻仓 codemode · af02a55 · evaluate.ts 274–303、src/core/autofix/autofix.ts 394–408、476–484",
 "src/cli/hooks/pi/evaluate.ts 在 autofix 开启时走独立路径。发布源码 residualBlocking 未按 severity 过滤。当前工作树已有相关修改，先测实际打包版本，不能推定改动已上线或每个拒绝都只有警告。")
#ev("O1","oss","Pi 1.10.0 · pi-agent-core/dist/agent-loop.js 165–201、342–370",
 "截断会为每个调用生成失败结果和开始、结束事件，工具批次可自然继续。pi-coding-agent/dist/core/agent-session.js 559–589 提供 messageEntryId 与 toolResultEntryIds。pi-ai/dist/api/openai-completions.js 916–947 按兼容性序列化历史字段。")
#ev("O2","oss","Cargo Book · External Tools · JSON messages",
 "Cargo 单条消息用 reason 区分事件，详细结构供机器消费。沿用结构化内部事件，将给模型的视图限制为一条可读动作。")
#ev("P1","paper","RFC 3629 第 3–4 节 · UTF-8 / RFC 9110 第 9.2.2 节 · Idempotent Methods",
 "UTF-8 标量占 1–4 个八位字节。HTTP 对非幂等重试要求有可靠依据，此处借用该原则，工具副作用另由工具元数据和回执判定。")
#text(size:8pt)[原文　#link("https://www.rfc-editor.org/rfc/rfc3629.html#section-3")[RFC 3629]　·　#link("https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2")[RFC 9110]　·　#link("https://doc.rust-lang.org/cargo/reference/external-tools.html")[Cargo External Tools]]
