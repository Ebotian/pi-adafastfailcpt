#import "../lib/schema.typ": delta
= 决策记录
#delta(id:"D01",ts:"20261223T144045Z",targets:("G-REL",),kind:"amend",reason:"以 TypeScript 声明身份补入可解析调用，保留旧图作差异基准。目标分出进程引擎，根入口仅依赖四个具名领域。",evidence:("B-G","C-R"))
#delta(id:"D02",ts:"20261223T144045Z",targets:("G-RUN",),kind:"tradeoff",reason:"建议把仅因墙钟过长而终止改为近期进展保护。保留显式硬限额及旧策略迁移，不再宣传经验 p95。",evidence:("B-W","P-LOSS","P-PHI"))
#delta(id:"D03",ts:"20261223T151200Z",targets:("R07","R20"),kind:"amend",reason:"历史 thinking 块默认按原始来源保护：来源不明或受限/带签名的块默认保留，仅显式来源宽松或 forcePruneThinking 时剥离。更新 tests/epoch_compaction.test.ts 夹具并补充未知来源保留断言。",evidence:("C-E","C-T","O-PI"))
#delta(id:"D04",ts:"20261223T151800Z",targets:("R18","R20"),kind:"amend",reason:"package.json peerDependencies[\"@earendil-works/pi-coding-agent\"] 由 \"*\" 收紧为 \">=1.10.0\"，与 README 最低兼容承诺和双宿主验证一致。同步更新 tests/ext_ctx_coexistence.test.ts 断言。",evidence:("C-S","C-R","O-PI"))
