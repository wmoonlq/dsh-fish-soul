# 代码审查报告：插电式 / 高内聚低耦合 / 可用性易用性可维护性

- 审查日期：2026-12-27
- 审查对象：抖音私信机器人（fish-soul 隔离试跑插件）
- 代码版本：分支 `refactor/pluggable-intents` @ `a5cb310`（基于探索分支 `2424088`、严格基线 tag `baseline/strict-v2` @ `a7a0d61`）
- 审查依据：用户要求**功能与业务可插电**、高内聚低耦合、可用性/易用性/可维护性、便于后续扩展。
- 结论：**核心架构整改通过（插件化骨架已落地，行为保持）；性能/回复质量/可靠性仍有条件项，建议不直接把性能与回复优化合并回主干，先按待办清单推进。**

## 1. 审查范围
- 新增/重构核心：`lib/intent-router.js`（重构前 828 行 → 现 93 行编排核心）、`lib/intents/**`（16 个模块，共约 900 行）
- 业务槽位：`lib/intents/slots/{chat,share-video,list-dms,conversation-messages,favorites,help}.js`
- 集成：`lib/intents/context.js`、`lib/intents/registry.js`、`lib/intents/prompts.js`、`lib/intents/classifier.js`、`lib/intents/query-rewrite.js`、`lib/intents/share-search.js`
- 入口与工具：`lib/index.js`、`lib/gateway-media.js`、`lib/index-tools.js`、`lib/db.js`、`lib/douyin-browse.js`
- 评测：`E:\agentwork\fish-soul-tests\**`（单测/离线/L4/L5/回复评分/严格 SLO）

## 2. 审查发现与处理

### 2.1 已修复（本次重构 `a5cb310`）

| 级别 | 位置（重构前） | 问题 | 处理结果 |
|---|---|---|---|
| 高（耦合） | `intent-router.js`（单文件 828 行） | 提示词/意图清单/规则匹配/查询改写/模型分类/5 个业务 handler/SQL/KV/外部进程调用全部混在一起；改一个业务要动多个区域，内聚低、耦合高 | 拆分为：编排核心 `intent-router.js`（93 行）+ `intents/registry.js` + `prompts.js` + `classifier.js` + `query-rewrite.js` + `context.js` + `matchers.js` + `util.js` + `share-search.js` + `slots/*`（每个槽位自己的 metadata/rules/handler 在同一个文件） |
| 高（不可插拔） | `classifyByRules` / `route` 的 `switch(decision.intent)` / `INTENT_IDS` / 硬编码提示词 | 新增业务必须同时改：INTENT_SPEC、分类器 prompt、INTENT_IDS、规则函数、LLM_HINT_RE、dispatch switch、help 文案、测试/文档；没有插件契约 | 新增 `createSlotRegistry` + 槽位契约（`id/label/branches/slots/action/classifierBlock/classifierRules/llmHints/matchRules/handle`）；支持 `createIntentRouter({ extraSlots })` 注入外部槽位；已用临时 `weather` 槽验证：注入后自动进入 spec、分类器 prompt、规则匹配 |
| 中（多处漂移） | 提示词、`INTENT_SPEC`、帮助文案 | 三份手写内容需要人工同步，容易漂移 | `prompts.js` 从注册表派生 `INTENT_SPEC`、`INTENT_CLASSIFIER_PROMPT`、`buildHelpText`；重构前后快照对比 `specSame/promptSame/rewriteSame/rulesSame` 全部为 true |
| 中（重复实现） | `intent-router.js` 与 `index-tools.js` | 抖音视频搜索的 Python 路径/环境变量/execFile 解析逻辑重复两份 | 抽到 `lib/intents/share-search.js` 共享；`index-tools` 的 `share_douyin_video` 工具改用同一服务 |
| 中（数据访问） | handler 内直接 `db.prepare/getKv/setKv/getGateway` | 数据、发送、归档能力散落在业务逻辑里，难替换 | 新增 `context.js` 注入 `db/kvGet/kvSet/sendText/archive/recentChannels/channelMessages/...`；handler 只通过 `ctx` 契约访问外部；`favorites/list-dms` 仍用 `ctx.db` 做只读查询（见待改进项 P1） |
| 低（可测试） | 模块边界模糊 | 难以分别对规则/分类/改写/槽位做测试 | 纯函数模块化后，单测/离线/L5 均可直接通过 `createIntentRouter({ extraSlots })` 替换依赖或扩展槽位 |

### 2.2 尚待改进（未在本次重构中解决 / 建议排期）

| 编号 | 级别 | 位置 | 问题与影响 | 建议 |
|---|---|---|---|---|
| P0 | 中 | `gateway-media.js` + `intent-router.js` | 路由返回 `handled:true` 后 gateway 直接 `{done:true}`，即使 `routed.sent=false`（直接回复/卡片发送失败）也不会进入 outbox 重发，inbox 已标 done，用户可能收不到反馈且无重试 | 让路由返回结构化结果（`handled/replySent/replyText/retryable`），失败时交给 gateway outbox/明确失败队列；补失败可观测与测试 |
| P1 | 中 | `lib/intents/slots/{favorites,list-dms}.js`、`context.js` | 槽位仍直接调用 `ctx.db.prepare` 查询收件箱/收藏表；数据 schema 变更会牵连业务槽位 | 增加 repository 层（`inboxStore/favoritesStore/archiveStore`），context 只暴露领域方法；迁移 SQL |
| P2 | 中 | 全局错误处理/日志 | 多处 `catch { return [] }` / `catch { /* 忽略 */ }` 静默吞错；缺少阶段计时与结构化日志（改写/分类/槽位执行/发送/回读） | 统一 `logger/metrics` 注入（带 requestId、stage、耗时、结果码）；失败样本进入 diag；先补阶段计时定位聊天/卡片慢 |
| P3 | 中 | 性能（严格 SLO 仍 FAIL） | chat P50 4.266/P90 4.965（目标 ≤3/4.5）；direct P90 3.638（≤3.0）；share P50 26.374/P90 27.836（≤20/25）；缺少各阶段耗时拆分 | 增加 rewrite/classify/slot/send/readback 阶段计时；再优化上下文/发送回读/分享面板等待（保留 verified 防重发） |
| P4 | 中 | 回复文案/错误信息 | 严格 RQS 探索后 84.3 B（仍 <85）；`视频没搜成：...` 等把内部错误直接给用户；仍有模板感/低分 dms_recent、conversation_recent 等 | 建立统一回复模板/错误码到人话映射表（`reply catalog`）；严禁把系统/底层错误直接透出；按严格评分继续做 batch2 |
| P5 | 中 | 测试/CI | 评测脚本、快照在 `E:\agentwork\fish-soul-tests` 仓库外；无 CI；live 用例读写 `/reload` 真实归档，历史污染让状态型用例波动；judge ±3~5 分漂移 | 测试/金标迁入仓库或独立包 + CI；状态型 live 用独立临时归档/夹具；judge 多轮平均并锁定版本 |
| P6 | 低 | `gateway-media.js` / `index.js` | 路由通过 `gateway.routeDouyinIntent = ...` 实例打补丁 + `typeof` 鸭子类型调用，接口隐式 | 定义正式 gateway dispatch 接口或事件总线（插件注册） |
| P7 | 低 | 配置/常量 | 搜索脚本默认路径 `E:\AICoding\tool\douyin-mcp`、Python 路径、超时(3s/4s)、limit/cap 等硬编码 | 收到配置 schema/环境配置；槽位可声明自己的配置项与默认值 |
| P8 | 低 | 类型与文档 | 无 TypeScript 类型检查；槽位契约仅注释说明；缺少架构文档 | 已补本篇及技术/业务架构 MD；建议给 slot/context 加 JSDoc + `tsc --checkJs` 校验 |

## 3. 验证结果（重构前后）
- 行为兼容快照（重构前 vs 重构后）：`INTENT_SPEC` 相同、`INTENT_CLASSIFIER_PROMPT` 逐字符相同、`QUERY_REWRITE_PROMPT` 相同、19 条默认规则输出逐条相同。
- 单元测试：`intent-router-unit.mjs`、`query-rewrite-unit.mjs` 全过。
- 离线评测：L1 意图 19/19、规则 16/16、0-LLM 跳过 3/3、改写 11/11、安全 3/3；L4 安全 9/9。
- 真实 LLM：重构后 L5 冒烟 10/10（1 轮），最终报告保留 3 轮 30/30。
- 插拔验证：`createIntentRouter({ extraSlots: [weatherSlot] })` 后 spec/prompt/规则自动包含 `weather`。
- DSH 重启：PID 35444，`state=running / loggedIn=true`；未重新跑全量 live（避免增加真实测试消息），合并前建议按回归清单复跑一次 live 关键用例。

## 4. 架构评审结论
- **插电式**：已满足第一阶段——新增槽位无需改核心，元数据/规则/执行/提示词/菜单自动派生；样例与契约见《技术架构》。
- **高内聚低耦合**：核心编排与业务槽位分离；数据/发送/归档经 `context` 注入；共享搜索服务去除重复。剩余数据仓储层可继续下沉。
- **可用性/易用性**：请求校验、超时回退、卡片账本、URL 防编造、严格评测已具备；但失败重试与错误文案仍需修复（P0/P4）。
- **可维护性/可扩展性**：文件从 828 行单文件拆为 16 个职责清晰模块（核心 93 行），槽位扩展有契约可依；测试与 CI 仍需工程化（P5）。
- **建议**：`refactor/pluggable-intents` 分支保留为架构候选，先处理 P0/P1/P3/P4，再合并主干；历史 `explore` / `baseline` 标签已保存。
