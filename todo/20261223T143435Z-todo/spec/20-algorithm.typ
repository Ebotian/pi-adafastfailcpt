#import "../lib/schema.typ": algo
= 算法与证明边界
N 为输入字节，K 为块数，M 为历史消息数，V、E 为图节点和边，C 为抓取容量。复杂度为目标，哈希表按均摊计。估算量与精确计数分开。每项公式在对应 FV 任务证明，物理效果另行实测。
#let yes(s) = (mode:"adopted",spec:s)
#let no(s,j,e,b:"invariant") = (mode:"deviated",spec:s,basis:b,justification:j,evidence:(e,))
#algo(id:"A-IO",name:"受限发布与读取",domain:"会话文件",formula:true,
 complexity:(work:"O(N)",span:"O(N)",extra:"O(1) streaming + registry"), error-bound:"可恢复字节误差 0，越权确认 0",
 evidence:("C-IO","O-FS","B-D"),priors:(
 parallel:yes("跨会话独立写，单会话原子保留配额"),
 probabilistic:no("显式所有权","随机后缀只降低碰撞频次，不能替代独占发布。","O-FS"),
 rolling:yes("增量计账和未提交项回收"),
 continuous:no("发布状态机","未发布和可读取必须离散地区分，避免返回悬空指针。","C-IO")),
 body:[预留、写入、独占发布、登记、交付逐步推进。已用 $u$、预留 $r$、限额 $Q$ 满足 $0 <= u+r <= Q$。失败释放自己的预留，禁止删除已交付对象。异常退出由下一次扫描对账。])
#algo(id:"A-FIT",name:"共享视图预算",domain:"文本与混排",formula:true,
 complexity:(work:"O(N + K log K)",span:"O(N + K log K)",extra:"O(N + K)"), error-bound:"成功输出字节超限 0，码点截断 0",
 evidence:("C-B","C-CM","P-UTF","B-D"),priors:(
 parallel:no("按原序分配","每次保留字幕都消耗同一个余量，独立决策会超配。","B-D"),
 probabilistic:no("实算 UTF-8","抽样熵可调预算，硬上限必须按最终编码逐字节核算。","P-UTF"),
 rolling:yes("累积长度、余量和偏移"),
 continuous:yes("保留占用率和信息量的平滑预算，最后向下分配整数")),
 body:[先在 4096 至 65536 B 间确定常规上限 $B$，解引用另限 32768 B。输出文本片段 $t_i$ 含头、摘要、占位，$k$ 为其个数。$L=sum_i "utf8"(t_i)+max(0,k-1)$。受理条件 $L<=B$。余量 $r'=r-c$ 仅在 $0<=c<=r$ 时合法，零份额不得回退成默认份额。视图无法容纳最小头则原样回退并显式归因。])
#algo(id:"A-E",name:"可编辑历史与因果采样",domain:"轮次",formula:true,
 complexity:(work:"O(N + M log M)",span:"O(N + M log M)",extra:"O(N + M)"),error-bound:"估算净收益算术误差 0，真实 tokenizer 无分布保证",
 evidence:("C-T","C-E","O-PI","B-P"),priors:(
 parallel:no("按事件先后处理","同一调用 ID 可被复用，后到的调用不能改变早期结果归属。","C-E"),
 probabilistic:no("按来源过滤","签名、用户和调用块不能用置信度阈值决定是否删除。","C-T"),
 rolling:yes("按模型隔离 EWMA，变更投影清空配对"),
 continuous:yes("使用平滑密度和双阈值，排序后重算实际收益")),
 body:[仅在可比轮次更新。$x=Delta "tok"/Delta "chars"$，$0.05<=x<=2$，以 $0<a<=1$ 做对数凸组合，最终夹紧并量化至六位。证明夹紧后的范围和无效样本不更新。$g=sum_i (b_i-a_i)-h$ 为编辑前后估算差扣除锚成本。仅 $g>=g_"min">0$ 时提交，投影为 $max(0,T-g)$。恢复次数每事件至多一次。])
#pagebreak()
#algo(id:"A-R",name:"进展与硬期限分离",domain:"子进程",formula:true,
 complexity:(work:"O(N + ticks)",span:"O(N + ticks)",extra:"O(C + 64 + 32)"),error-bound:"窗口计数、回执次数与尾长误差 0，风险值非概率保证",
 evidence:("C-W","B-W","P-PHI","P-LOSS","O-W"),priors:(
 parallel:yes("独立命令并发，各自拥有环和取消信号"),
 probabilistic:yes("间隔分布只参与风险评分，保留明确的硬限额"),
 rolling:yes("固定槽与按字节覆盖的环"),
 continuous:yes("保持平滑风险，施加近期进展的离散保护")),
 body:[环长 $m=64$，变更位置 $i'=(i+1) mod m$，旧槽空时 $d=0$。$S'=S-d+x$，$Q'=Q-d^2+x^2$。只读假设不得改槽。用有界整数或误差分析避免把实数恒等式当作浮点精确性。抓取长度 $min(C,N)$。明确期限先于启发式判定，仍有近期进展时禁止单凭墙钟风险终止。])
#algo(id:"A-C",name:"宿主选项与终态协议",domain:"Codemode",formula:true,
 complexity:(work:"O(N + K)",span:"O(N + K)",extra:"O(N + K)"),error-bound:"合法上限放宽 0 ms，调用计数差 0",
 evidence:("O-CM","C-CM","B-W"),priors:(
 parallel:no("按钩子次序提交","Pi 顺序传递可变结果，两个插件必须以当前视图为输入。","O-PI"),
 probabilistic:no("精确首行语法","误识别普通注释会丢失限额，修复非法值会改变程序语义。","O-CM"),
 rolling:yes("按调用关联并限制缓存，用预计算字节前缀选择预览"),
 continuous:no("整数毫秒与枚举终态","宿主拒绝非整数，舍入可能让本应被拒绝的输入通过。","O-CM")),
 body:[仅合法请求进入限额交集。两者均存在时 $d=min(d_"request",d_"cap")$，一个存在时沿用该值，均未知时省略。$n_"shown"+n_"omitted"=n_"total"$，空数组仍有终态。独立记录观测到的执行时长与配置限额。])
#algo(id:"A-G",name:"双图与交付一致性",domain:"静态验收",formula:true,
 complexity:(work:"O(V+E) per SCC",span:"O(V+E)",extra:"O(V+E)"),error-bound:"给定图循环成员误差 0，接口边需额外核验",
 evidence:("B-G","C-R","O-TS","P-SCC"),priors:(
 parallel:yes("模块与调用图独立求解，工作量相加，跨度取较大值"),
 probabilistic:no("精确边集合","漏掉一条反向调用就可能把有环依赖误报为无环。","P-SCC"),
 rolling:no("固定提交快照","跨版本边不能合并，删除边也可能拆分原有强连通分量。","B-G"),
 continuous:no("图与导出集合比较","文件依赖有明确方向，权重不能抵消向上边。","C-R")),
 body:[对文件和函数各验一次。存在非空返回路径的点恰为循环成员，包括自环。内部依赖 $u arrow.r v$ 满足 $r(u)>r(v)$（仅模块层级）。核对顶点和边的双向差集，不把 Kahn 剩余尾节点算进循环。])
