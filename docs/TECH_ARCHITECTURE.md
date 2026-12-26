# 技术架构说明（抖音私信机器人 / 插电式意图槽位）

- 更新日期：2026-12-27
- 运行环境：隔离 DSH 0.3.0-rc.5（`%TEMP%\opencode\dsh-home-test`，端口 18990，当前 PID 35444）
- 代码分支：`refactor/pluggable-intents` @ `a5cb310`
  - 前置：`explore/strict-v2-optimization` @ `2424088`；严格基线 tag `baseline/strict-v2` @ `a7a0d61`
- 本地仓库：`%TEMP%\opencode\dsh-fish-soul`（**未 push**；基线另存 `E:\agentwork\fish-soul-tests-baseline-strict-v2`）

## 1. 架构总览

```
                        ┌──────────────────────────────┐
                        │       抖音私信（主人）        │
                        └──────────────┬───────────────┘
                                       │ 入站消息（push 事件 + 轮询兜底）
         ┌─────────────────────────────▼─────────────────────────────┐
         │ channels/douyin.js + douyin-inbox.js                      │
         │ 专用 Edge / 会话身份校验 / 收件箱持久化（soul.db）          │
         └─────────────────────────────┬─────────────────────────────┘
                                       │
         ┌─────────────────────────────▼─────────────────────────────┐
         │ gateway-media.js (onDouyinMessage)                        │
         │ 身份/主人/白名单/暂停/stale/trusted 过滤 → enqueue / route  │
         └───────────────┬───────────────────────────┬───────────────┘
                         │ 未命中或 chat              │ handled 槽位
                         ▼                           ▼
         ┌────────────────────────────┐   ┌──────────────────────────────┐
         │ 原聊天 Agent（deepseek-flash）│   │ intent-router.js（93行编排） │
         │ 人格/记忆/工具/会话上下文     │   └───────┬──────────────────────┘
         └────────────────────────────┘           │
                                                  ▼
         ┌────────────────────────────────────────────────────────────┐
         │ lib/intents/**（插电式核心）                                │
         │  ① query-rewrite（按需：会话历史+最近分享→自包含请求）       │
         │  ② classifier（槽位规则 matchRules → llmHints 提示→LLM JSON）│
         │  ③ registry（槽位注册表：意图校验/优先级/分发）             │
         │  ④ slots/*（业务插件：metadata+rules+handle）               │
         │  ⑤ context（注入：db/kv/send/archive/archiveDb/history）    │
         │  ⑥ prompts（由槽位派生 spec/分类器 prompt/帮助文案）        │
         └───────────────────────────┬────────────────────────────────┘
                                     ▼
         ┌────────────────────────────────────────────────────────────┐
         │ 外部能力/数据                                                │
         │  sendDouyin（原生卡片/文本回读）；chat-archive.db；soul.db；  │
         │  douyin_seen；stickers；douyin-mcp 只读搜索脚本（share-search）│
         └────────────────────────────────────────────────────────────┘
```

## 2. 目录与模块职责（lib/）

### 2.1 意图/槽位系统（本次重构核心，16 文件）
| 文件 | 行数 | 职责 |
|---|---:|---|
| `intent-router.js` | 93 | 对外兼容门面 + 编排 `route()`：改写→分类→槽位分发→发送/归档；导出 `createIntentRouter`、`INTENT_SPEC`、提示词、`classifyByRules` |
| `intents/registry.js` | 57 | 槽位注册表：契约校验、`extraSlots` 插电、规则按 `rulePriority` 依次匹配、按 `specOrder/promptOrder` 排序 |
| `intents/prompts.js` | 58 | 由槽位元数据自动生成 `INTENT_SPEC`、`INTENT_CLASSIFIER_PROMPT`、帮助文案；`QUERY_REWRITE_PROMPT` 独立管理 |
| `intents/classifier.js` | 51 | `shouldTryLlm`（由槽位 `llmHints` 汇总）、`validDecision`（intent/branch 必须已注册）、LLM JSON 分类（超时 4s）、规则→LLM→chat 兜底 |
| `intents/query-rewrite.js` | 116 | 指代/省略触发判断；确定性状态改写（“再来一个/换成X的”）+ 轻量 LLM 改写（超时 3s）；URL/短链防编造校验 |
| `intents/context.js` | 112 | 注入式上下文：`db/kvGet/kvSet/getGateway/sendText/archive/recentChannels/channelMessages/findContactChannel/formatMessages/shareState/recentHistoryText` |
| `intents/matchers.js` | 70 | 共享正则与纯函数：分享命令/链接/改写线索；联系人/关键词/数量抽取；序数主题提取 |
| `intents/util.js` | 26 | `oneLine/briefText/channelLabel/conversationIdOk/shareScopeOf` |
| `intents/share-search.js` | 23 | 共享只读视频搜索桥（旧 douyin-mcp `video_search_json.py`，env 可覆盖 Python/目录） |
| `intents/slots/share-video.js` | 153 | 分享视频槽位：metadata + 规则 + 链接/关键词/续发/随机分支 + 原生卡片发送 + 交付 scope/最近列表 |
| `intents/slots/list-dms.js` | 80 | 看私信槽位：最近/未读/按联系人；优先展示主人最新一句；技术性缺口只记日志不打扰用户 |
| `intents/slots/conversation-messages.js` | 76 | 对话栏槽位：最近/搜索/按联系人；过滤长助手回复避免嵌套，显示折叠数 |
| `intents/slots/favorites.js` | 69 | 收藏槽位：读取 `douyin_seen.collected=1` + 表情包目录，输出空/有内容文案 |
| `intents/slots/help.js` | 28 | 菜单槽位：规则识别；回复由注册表自动生成（新增槽位自动出现） |
| `intents/slots/chat.js` | 17 | 普通聊天元数据（默认兜底，route 返回 handled:false 走原 Agent） |
| `intents/slots/index.js` | 15 | 内置槽位清单 `builtInSlots` |

### 2.2 已有集成模块（复用）
- `lib/index.js`：插件装配；`createIntentRouter({db,getGateway,getArchiveDb,getStickers,archiveLine,callLlm,personaName,log})` 后挂到 `gateway.routeDouyinIntent`（当前为实例方法 duck-typing）。
- `lib/gateway-media.js`：`onDouyinMessage` 在 `trusted` 校验之后、`enqueue` 之前调用路由；命中 `handled:true` 返回 `{done:true, review:'intent:<intent>/<branch>'}`，chat 继续走原模型。
- `lib/channels/douyin.js` / `lib/douyin-inbox.js` / `lib/douyin-adapter.js` / `channels/vendor/douyin-bridge/*`：入站事件/轮询、去重、身份、keep-open 发送、原生卡片、交付账本 `douyin.cardDelivery.*`。
- `lib/db.js`：`soul.db` 表结构（`douyin_seen.collected` 迁移等）。
- `lib/index-tools.js`：`share_douyin_video` 工具复用 `share-search.js`；仍保留 Agent 直调工具作为兜底能力。
- 评测：`E:\agentwork\fish-soul-tests\**`（离线金标、L4 安全、L5 真实 LLM、RQS 回复评分、SLO、记分卡）。

## 3. 插电式槽位契约（扩展点）

槽位插件对象（放在 `lib/intents/slots/` 或外部注入）：

```js
export const mySlot = {
  id: 'my_feature',                 // snake_case，唯一
  label: '我的功能',
  description: '给分类器/文档看的说明',
  branches: { default: '默认分支说明' }, // 对象或数组；LLM 只能返回已注册分支
  slots: { arg: '参数说明' },        // 槽位说明（进入 INTENT_SPEC 与提示词）
  action: 'my_feature',
  specOrder: 6, promptOrder: 7, rulePriority: 25,
  classifierBlock: `7. my_feature\n   - default：... slots: {"arg":"..."}`,
  classifierRules: ['- ...'],
  llmHints: ['关键词'],              // 决定何时值得调用分类 LLM
  helpLabel: '我的功能', helpExample: '帮我用一下我的功能',
  matchRules(text) {                  // 返回 {intent:'my_feature',branch,slots,confidence,by:'rule'} 或 null
    return null;
  },
  async handle(decision, ctx, m, cfg, convId) { // 返回 {sent, ok?, replyText} 或字符串
    return { sent: false, replyText: '完成' };
  }
};
```

注入方式（不改核心）：

```js
const router = createIntentRouter({ ...deps, extraSlots: [mySlot] });
// 自动生效：router.spec / router.prompt / 规则匹配 / 路由分发 / 帮助文案
```

已用临时 `weather` 槽位验证：inject 后 `spec` 含 `weather`、`prompt` 含第 7 项、`registry.matchRules('今天天气')` 命中 `weather`。

## 4. 核心数据流（一次主人私聊）

1. **入站**：`channels/douyin.js` 收到 push/轮询 → `douyin-inbox.js` 入库去重（`soul.db douyin_inbox`，平台消息号优先去重）。
2. **网关**：`gateway-media.js onDouyinMessage` 做自身回声、身份、主人/白名单/暂停/超时校验；通过后调用 `routeDouyinIntent(m,cfg)`。
3. **路由编排**：
   - 非主人或空文本直接返回 `handled:false`。
   - `query-rewrite`：仅指代/省略线索触发；确定性改写（再来一个/换成X的）0 调用；其他查最近 6 条归档+最近分享状态，调用 `models.other`（`deepseek-official/deepseek-flash`）输出严格 JSON；校验链接必须来自历史/原文；失败/超时/低置信回退原句。
   - `classifier`：槽位 `matchRules` 按优先级匹配；未命中且带 `llmHints` 才调分类 LLM（JSON，4s 超时，置信度≥0.65，intent/branch 白名单）；否则 `chat`。
   - `dispatch`：`registry.get(intent).handle(decision, ctx, m, cfg, convId)`；结果统一 `{sent, ok, replyText}`；非 `sent` 文本通过 `ctx.sendText` 发送；失败仅记录/返回状态（见待改进 P0）。
   - 归档：通过 `journal.add` 写用户原文与已发回复到 `chat-archive.db`；返回 `handled:true` → inbox done；`chat` 返回 `handled:false` → 原 Agent 模型正常处理。
4. **发送链路**：`douyin-adapter.send` → 文本回读或原生卡片（`channels/vendor/douyin-bridge` 分享面板）→ 卡片交付账本 `douyin.cardDelivery.<hash>.<videoId>`（`submitted/verified/unknown/not_sent`）；`shareScopeOf(m)` 使用完整 messageId，保证“再发一下”是新投递。
5. **配置/模型**：
   - `fish-soul-config.json`：`models.other`/`chatModels.private` 切 `deepseek-official/deepseek-flash`；其余后台模型保留 OpenCode Go。
   - 搜索桥：`DOUYIN_MCP_PYTHON`（默认 `%LOCALAPPDATA%\agent-runtime\python\python.exe`）、`DOUYIN_MCP_DIR`（默认 `E:\AICoding\tool\douyin-mcp`）。
   - 私信开关：`autoReply=true`、`replyAll=false`、`masterUid=douyin:1508136185249384`、`masterName=/reload`、`shareCard=true`、`groupReply=false`、`callNames=[肥鱼,💩兔子]`。

## 5. 数据与存储

| 存储 | 关键表/键 | 用途 |
|---|---|---|
| `soul.db` | `douyin_inbox` / `douyin_inbox_gap` | 入站收件箱、处理状态/缺口 |
| `soul.db` | `chat_session`、`kv` | 会话映射；分享状态（`intent.share.*`、`douyin.share.recent`）、卡片账本（`douyin.cardDelivery.*`）、收藏列迁移等 |
| `soul.db` | `douyin_seen(collected)` | 本地刷视频收藏记录（看收藏槽位数据源；抖音 App 收藏夹 API 未接） |
| `chat-archive.db` | `chat_text` | 当前会话归档：查私信摘要、对话栏最近消息、问题改写历史 |
| 浏览器目录 | `fish-soul/douyin-browser/edge` | 抖音专用 Edge profile（登录态；禁止动真实 Edge） |
| 外部 | `douyin-mcp/scripts/video_search_json.py` | 只读关键词搜索；沿用旧凭据，不用于发送 |

## 6. 安全 / 可用性 / 性能机制
- **权限**：只有 `onDouyinMessage` 中主人私聊且 `trusted`（`autoReply && !stale && !paused && (master||allowList||replyAll)`）之后才调用路由；群聊不调用；路由内再次校验 `m.userId===cfg.masterUid`；回复只能走 `masterDouyinConvId`。
- **防编造**：改写结果中的抖音 URL/短链/ID 必须在原句/历史/最近视频状态出现；分类 intent/branch 必须在注册表白名单；所有槽位只做本地只读查询或确定性发送。
- **降级**：改写 3s/分类 4s 超时；无效 JSON/低置信/网络错误回退原句/chat；路由异常捕获后回退原 Agent；不阻塞主流程。
- **防重复**：inbox 按 `(conv_id,message_id)` 去重，平台消息号优先；卡片交付账本 + 完整 messageId scope 防止重发；卡失败有 `not_sent/unknown` 状态。
- **可用性**：目前 `handled:true` 时 gateway 直接 `done`，`sent=false` 未接 outbox（待改进 P0）；错误文案仍有技术细节（P4）；观测缺阶段计时（P2/P3）。
- **性能现状（严格 v2）**：chat P50 4.266s/P90 4.965s；direct P50 1.604s/P90 3.638s；share P50 26.374s/P90 27.836s；卡片/分享面板是主要慢点；详见 `SCORECARD.md`。

## 7. 评测与质量体系
- **L1 离线金标**：`eval/offline_eval.mjs` + `golden_cases.json`（19 意图金标 + 11 改写金标；不联网/stub；规则与流水线）
- **L2 Live 回归**：`intent_live_test.py`（合成 `/reload` 入站 12 用例；inbox done/bot_rows=1/卡片 verified）
- **L3/L4/L5**：`strict_latency_test.py`；`eval/safety_eval.mjs`（9 项安全/静态守卫）；`eval/llm_eval.mjs`（真实 deepseek-flash，默认 10 例×3 轮；当前 30/30）
- **回复质量 RQS**：`eval/reply_judge.mjs` + `reply_rubric.json`（judge-v2 五维严格评分 + 硬上限）；`eval/scorecard.py` 合成综合分（RQS 40% + 理解 20% + 性能 25% + 可靠性 15%）、历史对比与自动修改建议。
- 当前严格基线（`baseline/strict-v2`）：**FAIL**、综合 79.0 C（封顶；原始 86.1）、RQS 75.4 D；探索分支回复优化后 RQS 84.3 B、原始 89.8（仍 FAIL，瓶颈在性能与 RQS<85）。详见 `EVAL_FRAMEWORK.md`、`SCORECARD.md`、`EXPLORATION_NOTES.md`。

## 8. 扩展指南（新增一个槽位）
1. 新建 `lib/intents/slots/<name>.js`，导出槽位对象（必须 `id/label/branches/slots/action`；`matchRules`/`handle` 可选，例：只读功能实现 `matchRules` + `handle`，仅元数据槽位可像 `chat.js`）。
2. 在 `lib/intents/slots/index.js` 加入 `builtInSlots`，或调用方 `createIntentRouter({..., extraSlots: [slot]})` 注入（适合实验/独立插件）。
3. 规则匹配按 `rulePriority` 排序（避免与既有槽位抢占）；分类提示词按 `promptOrder`、意图清单/帮助按 `specOrder` 自动生成。
4. 如需外部数据/发送：先在 `context.js` 暴露清晰方法（不要在新槽位里直接 import gateway/db 实现；若必须只读可临时用 `ctx.db`，后续迁移 repository）。
5. 测试：单测（规则/槽位）→ `offline_eval` → `safety_eval` → `llm_eval --trials 3` → live 子集 → `reply_judge` → `scorecard`；严格分提高且硬门槛通过才合并。
6. 文档/菜单：填写 `helpLabel/helpExample`，帮助文案自动出现；无需改 `intent-router.js`。

## 9. 当前分支与状态
| 项 | 值 |
|---|---|
| 代码仓库/分支 | `%TEMP%\opencode\dsh-fish-soul`，`refactor/pluggable-intents` @ `a5cb310` |
| 历史基线 | tag `baseline/strict-v2` @ `a7a0d61`；评测快照 `fish-soul-tests-baseline-strict-v2` |
| 探索分支 | `explore/strict-v2-optimization` @ `2424088`（回复文案优化，RQS 84.3 B / raw 89.8） |
| 隔离 DSH | PID `35444`，地址见 `%TEMP%\opencode\dsh-web-logs\out.log`；`state=running, loggedIn=true` |
| 版本控制 | 仅本地提交，**未 push**。 |
