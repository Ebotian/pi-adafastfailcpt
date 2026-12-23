#import "../lib/schema.typ": todo
= 实施顺序
先固定接口和失败样本。T02、T04、T05、T06 可并行，T03 和 T07 汇入 T08。改动同一文件按函数归属串行合并，最终统一核对导出与拓扑。
#todo(id:"T01",title:"冻结语料、工具链和基线，建 qa/run 与失败自检",reqs:("R01",),modules:("api",),status:"verified")
#todo(id:"T02",title:"统一会话授权与独占落盘，接入配额和恢复参数",reqs:("R02","R03"),modules:("io",),deps:("T01",),status:"verified")
#todo(id:"T03",title:"集中编码、视图计量与零配额分配",reqs:("R04",),modules:("txt","adm"),deps:("T02",),status:"verified")
#todo(id:"T04",title:"恢复投影、图像记账与采样失效，限定恢复事件",reqs:("R06","R09"),modules:("ctx","tel","epoch"),deps:("T01",),status:"verified")
#todo(id:"T05",title:"验证脚本首行与限额，保留宿主拒绝语义",reqs:("R10",),modules:("cfg","cm","ff"),deps:("T01",),status:"verified")
#todo(id:"T06",title:"修复窗口别名，校准进展保护与家族统计",reqs:("R12","R13"),modules:("risk","cfg"),deps:("T01",),status:"verified")
#todo(id:"T07",title:"分离 Bash 引擎、终态裁决与有界捕获，验证真实注册",reqs:("R14","R15"),modules:("proc","ff"),deps:("T02","T06","T05"),status:"verified")
#pagebreak()
== 集成与发布
#todo(id:"T08",title:"统一两个钩子的正文、摘要、调用档案与显示顺序",reqs:("R05","R11"),modules:("ctx","cm","ff","adm"),deps:("T03","T04","T05","T07"),status:"verified")
#todo(id:"T09",title:"按历史来源保护内容，修正锚证据与净收益",reqs:("R07","R08"),modules:("epoch","tel"),deps:("T03","T04"),status:"verified")
#todo(id:"T10",title:"冻结命名导出和实际边，替换正则门禁并消除规划差异",reqs:("R16","R17"),modules:("api","cm","proc","epoch","adm"),deps:("T08","T09"),status:"verified")
#todo(id:"T11",title:"比较全链路时空与信息保真，运行基线及当前套件",reqs:("R19","R20"),modules:("adm","epoch","api"),deps:("T10",),status:"verified")
#todo(id:"T12",title:"真实安装、声明及跨版本矩阵，归档验收后方可发布",reqs:("R18",),modules:("api","ff","ctx"),deps:("T11",),status:"verified")
