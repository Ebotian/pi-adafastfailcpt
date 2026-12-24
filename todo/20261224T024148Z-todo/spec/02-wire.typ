#import "00-goal.typ": note, teal
= 一维字节流，按下一步动作写
#note[下表是*候选提示的完整形式*，英文与现有 Pi 工具接口保持一致。每行都是独立示例，右侧字节数由 Typst 对 UTF-8 实际编码计数。落地时按下方规则扣除宿主已给的信息。正常轮、自动修复成功及证据已经足够时输出空串。]
#let samples = (
 ("首次 · 有标记","codemode not run. Send one short call with code only. Skip long comments."),
 ("首次 · 无标记","codemode not run. Send one short, self-contained code block."),
 ("二次 · 同事件","Still not run. Keep only the first check and return its result."),
 ("三次 · 停止重试","No call ran. Stop retrying this script. Report the blocker."),
 ("可编辑的写入","write not run. Send one smaller edit to the target."),
 ("执行不明","Execution unknown. Check the last result before retrying."),
 ("已部分执行","2 calls finished. Call 3 timed out. Keep results 1-2. Check call 3 only."),
 ("唯一语法位置","Parse failed at 7:12. Close the string on line 7."),
 ("重复失败","Same error twice. Change one input and check the result."),
 ("仅正文截断","Continue from the last complete sentence. Skip the recap."),
 ("期限优先","38s left. Use the saved result from call 2. Finish now."),
)
#table(columns:(31mm,1fr,12mm),inset:4.6pt,stroke:0.4pt+luma(210),fill:(_,y)=>if y==0 {rgb("#e9eff6")},
 table.header([*触发条件*],[*模型所见 · 无额外前后缀*],[*B*]),
 ..samples.map(((label,s))=>{
   let n=bytes(s).len()
   assert(n<=96)
   return (label,raw(s),str(n))
 }).flatten())
#for (label,s) in samples [#metadata((case:label,content:s,size:bytes(s).len())) <wire-sample>]
== 线性阅读顺序
*已知结果 → 唯一定位 → 一个动作。* 允许省略已由相邻回执明确给出的事实。动态字段只收枚举、受限工具名、十进制序号、秒数、行列。行列注明解析器单位，表中为一基行列。动作选取基于结构化修复码，不做语义相似度推断。任意日志、用户原话、隐藏思考、命令和路径都不能插进指令。可验证的结果片段只放在工具数据区。未确定的定位整段删除。

*计费与去重。* 仅新增一行，不加 JSON 外壳、标题、尾换行或多选菜单。整个提示按 `Buffer.byteLength(text,"utf8")` 计，若拼接还须计入分隔 LF。先删可选字段，再换完整短句，仍放不下就返回空串。传输封装、已有错误、锚点和提示分别记账，另测最终序列化输入总量。预留空间不足时不为提示挤掉唯一错误、已有回执或非文本块。

*三种不提示。* ① 成功而冗长的脚本只计数。② 已由可信适配器给出同一修复码和定位或宿主提示已给出下一步时不重复。③ 未授权的工具和已过期的证据不进入候选。多故障只选最先阻塞执行的一项，优先级为期限、部分执行或未知、截断、确定性诊断、重复失败。

== 轨迹对照应当产生什么
*Griffin* T30–33 依次为短调用、缩到首项、停止同态重试、无新增。第四轮仍保留宿主回执。T34 只走期限。
*easy_cgi* T41 无预算标记，选完整短调用，T42 有新结果即清零。
*Fileury* T67 的长注释和期限同时出现，收尾胜出。
*cutter* 连撞十次与 *speed-pwn-4* 已通过会话均按结果判断，不能凭连续计数强制停机。

== 能删掉的每个字节
同一轮 Pi 已明确告知未执行且给了通用重发建议时，选择增量短句，省去重复状态。例如首次带标记时仅追加 `One short check. Return its result. Skip long comments.`。已有同一具体动作时再减到 0 B。工具只知道失败位置时，优先显示精确定位，禁止编造原因。时间、调用号和错误位置均来自当前可信记录，表中示例值不作默认值。
