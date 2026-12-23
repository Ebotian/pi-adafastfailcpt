#set par(leading: 0.39em)
#set block(spacing: 3pt)
#import "../lib/schema.typ": evidence
= 证据索引
#let data = ("G-DATA",)
#let run = ("G-RUN",)
#let rel = ("G-REL",)
#let all = data + run + rel
#evidence(id:"C-IO", kind:"code", goals:data+run, source:"src/core/spill.ts 63–166, 218–273, 319–424",
 summary:"路径展示、文件可读性与会话归属尚未分开。临时写在清理区之外，独占链接失败的降级会改变覆盖语义。")
#evidence(id:"C-B",kind:"code",goals:data,source:"src/engines/admission.ts 111–133, 536–688, 731–985 • core/entropy.ts 106–162",
 summary:"运行段求和遗漏分隔开销，零配额回退到默认值。文本、混排与脚本各自计算预算。")
#evidence(id:"C-E",kind:"code",goals:data,source:"src/engines/epoch.ts 207–237, 465–520, 588–689, 758–859, 988–1489",
 summary:"历史候选取决于当前模型和年龄，命令映射与结果遍历分离。净回收已扣锚，回滚已有部分支持。")
#evidence(id:"C-T",kind:"code",goals:data,source:"src/extensions/ctx_snr_plugin.ts 221–309, 327–460, 473–625, 697–837 • estimators/telemetry.ts 78–214",
 summary:"回退估算遍历原始分支，只有文本会进入本轮增量。模型事件清空采样基线，保留已学习统计。")
#evidence(id:"C-CM",kind:"code",goals:run+data,source:"src/engines/watchdog.ts 185–247, 362–511, 524–704, 724–1001 • extensions/fail_fast_plugin.ts 203–356",
 summary:"脚本选项的宽松识别与宿主有差异。完整调用列表、正文及头部由不同路径缩减。")
#evidence(id:"C-W",kind:"code",goals:run,source:"src/estimators/hazard.ts 49–56, 100–218, 241–309 • engines/watchdog.ts 120–159, 1045–1233",
 summary:"窗口共享数组，尾部统计依残差幅度更新，墙钟累计风险可单独触发终止。流捕获由分块数组承载。")
#evidence(id:"C-F",kind:"code",goals:run,source:"src/extensions/fail_fast_plugin.ts 167–183, 360–376, 429–562 • core/config.ts 114–134",
 summary:"宿主加载失败返回空，UI 和 shell 前缀均跨越生命周期边界。默认包装的配置转发缺少 flat。")
#evidence(id:"C-R",kind:"code",goals:rel,source:"scripts/check_dag.ts 10–74, 99–157, 182–218 • src/index.ts 1–178 • package.json",
 summary:"现有正则与 Kahn 检查文件层。发布和 CI 的包验证路径不同，peer 范围为星号。")
#evidence(id:"C-S",kind:"code",goals:all,source:"tests/admission.test.ts 306–349 • tests/watchdog.test.ts • tests/audit3–5_regressions • .github/workflows",
 summary:"已有纯计算分层预算、进程树、历史回归与导入冒烟。原测试按提交固定，新增样本另行标记。")
#evidence(id:"P-UTF",kind:"paper",goals:data,source:"RFC 3629 第 3–4 节 • RFC 8259 第 8.1–8.2 节",
 summary:"UTF-8 边界按完整标量值判定。JSON 能表示未配对代理项，语法可解析不保证跨实现一致。")
#evidence(id:"P-PHI",kind:"paper",goals:run,source:"Hayashibara et al., The φ accrual failure detector, IS-RR-2004-010",
 summary:"对象是心跳到达间隔与怀疑程度。工具输出不保证周期，静默不直接等价于进程死亡。")
#evidence(id:"P-LOSS",kind:"paper",goals:run,source:"Banca d’Italia, Working Paper 1288, p. 10, expectile 与 quantile 损失",
 summary:"非对称平方损失与分位数的分段线性损失不同。带下限、舍入、筛选的在线值不能宣称无偏 p95。")
#evidence(id:"P-SCC",kind:"paper",goals:rel,source:"Tarjan 1972, SIAM J. Comput. 1(2), 146–160 • RFC 2119",
 summary:"按强连通分量定位循环。线性复杂度以已构造邻接图为前提，不含 TS 解析。工具采用双遍 Kosaraju。")
#pagebreak()
== 开源实现与本地观察
#evidence(id:"O-PI",kind:"oss",goals:all,source:"已安装 Pi 1.11.0 • dist/core/session-manager.js 238–283, agent-session.js 3690–3723, extensions/runner.js 915–986",
 summary:"Pi 先处理压缩再投影，压缩后 usage 可为空。结果钩子依次接收前一处理结果，替换正文时缺失的结构化输出会被删除。")
#evidence(id:"O-CM",kind:"oss",goals:run+data,source:"Pi 1.11.0 • pi-codemode/dist/source.js 58–96 • pi-coding-agent/dist/extensions/codemode/execute.js 519–617",
 summary:"宿主严格识别首行前缀，超时为正安全整数且不超过计时器范围。排队也耗时，未启动脚本可返回空 calls。")
#evidence(id:"O-W",kind:"oss",goals:run,source:"Apache Pekko • Phi Accrual Failure Detector / GNU coreutils timeout.c",
 summary:"参考心跳可接受停顿与超时进程状态的独立记录。保留 Pi 进程树管理，不移植外部默认阈值。")
#evidence(id:"O-FS",kind:"oss",goals:data+run,source:"Linux man-pages • link(2), rename(2)",
 summary:"link 遇既有目标失败，普通 rename 可替换目标。可见性原子性、独占与断电持久性是不同承诺。")
#evidence(id:"O-TS",kind:"oss",goals:rel,source:"本地 typescript/lib/typescript.js • createProgram, resolveModuleName, getResolvedSignature",
 summary:"按声明身份解析别名、重导出和调用。函数类型接口另列，避免用名字猜测动态绑定。")
#evidence(id:"B-0",kind:"probe",goals:all,source:"evidence/baseline.log • evidence/pack.log",
 summary:"隔离导出 HEAD，复用本地依赖。lint、文件图、双 typecheck、原测试、构建、实际 npm 包、NodeNext 与双运行时导入通过。",
 metrics:(tests:57,files:14,assertions:574,pooled_p99_ms:2.434,exports:93))
#evidence(id:"B-D",kind:"probe",goals:data+run,source:"evidence/replay.mjs → replay.log • disk / join / zero-share / order / tiny / unicode",
 summary:"实盘、真实编码和 API 观测。图文样本只使用块形状，未验证媒体解码。小预算结果受临时路径长度影响。",
 metrics:(mode:"0644",join_B:4097,deref_B:65538,cap_B:32768))
#evidence(id:"B-P",kind:"probe",goals:data,source:"evidence/replay.log • branch / hooks / anchor / diskTime",
 summary:"Pi 会话投影与插件估算分离。真实 shell 短路仍被标记验证。写盘两次预热后各 20 次，峰值包含此前操作。",
 metrics:(branch_tok:4201,image_added:0,p95_128k_ms:3.226,p95_1m_ms:17.603))
#evidence(id:"B-W",kind:"probe",goals:run,source:"evidence/replay.log • quickjs / parser / tail / ring / active / bash",
 summary:"真实 QuickJS、Pi 解析器和本地 bash。时间序列为构造输入，不能据此估算线上误杀率。",
 metrics:(timeout_ms:50,calls:0,ring_sum:5500,slots:6400,tail_s:271.8))
#evidence(id:"B-G",kind:"probe",goals:rel,source:"evidence/graph.mjs → graph.log • 当前 TypeScript 源码",
 summary:"模块与可解析调用图均无循环。37 项接口表达式去重后待分类，不能据此宣称动态调用全覆盖。",
 metrics:(files:11,imports:25,named:158,calls:231,indirect:37))

#evidence(id:"B-Z",kind:"probe",goals:data+run,source:"evidence/invariants.smt2 • lemmas.sh → lemmas.log",summary:"Z3 4.16.0 验证 11 个整数与布尔基础引理，全部反例不可满足。未证明 TS 实现等价、完整事件交错及浮点误差，不冲抵任何目标探针。",metrics:(unsat:11))

== 可查原文
#link("https://datatracker.ietf.org/doc/html/rfc3629#section-3")[RFC 3629] ·
#link("https://datatracker.ietf.org/doc/html/rfc8259#section-8.2")[RFC 8259] ·
#link("https://dspace.jaist.ac.jp/dspace/handle/10119/4784")[φ 原文] ·
#link("https://www.bancaditalia.it/pubblicazioni/temi-discussione/2020/2020-1288/en_tema_1288.pdf#page=10")[损失函数] ·
#link("https://pekko.apache.org/docs/pekko/current/typed/failure-detector.html")[Pekko] ·
#link("https://github.com/coreutils/coreutils/blob/master/src/timeout.c")[GNU timeout] ·
#link("https://man7.org/linux/man-pages/man2/link.2.html")[link] ·
#link("https://man7.org/linux/man-pages/man2/rename.2.html")[rename] ·
#link("https://doi.org/10.1137/0201010")[SCC] ·
#link("https://www.rfc-editor.org/rfc/rfc2119.html")[RFC 2119]
