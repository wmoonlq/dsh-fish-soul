# 业务架构说明（抖音私信机器人）

- 更新日期：2026-12-27
- 业务定位：**主人专属的抖音私信后台机器人**（隔离试跑版 fish-soul 插件）
- 对应代码分支：`refactor/pluggable-intents` @ `a5cb310`（插电式槽位架构；未 push）

## 1. 业务定位与边界

- **是谁**：跑在 DSH 上的 fish-soul 人格机器人「鱼（feiyu）」，通过专用 Edge/抖音接口收发主人私信。
- **服务谁**：只服务**主人本人**（`masterUid=douyin:1508136185249384`，抖音昵称 `/reload`，机器人小号「💩兔子」）。
- **做什么**：抖音私信里的自然语言交互——普通聊天、分享抖音视频、看私信、看对话栏消息、看收藏、看功能菜单。
- **不做什么 / 边界**：
  - 群聊自动回复默认关闭（`groupReply=false`）；白名单外/陌生人只按原记忆归档策略，不会触发新路由动作。
  - 不提供斜杠命令：视频分享/看消息等全部通过自然语言触发（无 `/share-video`）。
  - 不直接调旧 `douyin-mcp` 的发送接口（只读搜索桥接），发送仍走浏览器原生分享面板与回读。
  - 收藏视频目前仅本地刷视频流程记录的 `douyin_seen.collected=1` 与表情包收藏；抖音 App 收藏夹/好友列表 API 未接。
  - 不保证 0 风控；保留限速、身份校验与发送回读。

## 2. 角色与上下文

| 角色 | 说明 |
|---|---|
| 主人（`/reload`） | 唯一可以触发路由动作的人；主人私聊消息进入意图路由 |
| 机器人（feiyu / 💩兔子） | 以人格化口吻回复；确定性槽位动作由路由直接生成回复，聊天交原 Agent 模型 |
| DSH 宿主 / fish-soul | 持久化记忆、人格、历史归档、浏览器通道、卡片交付账本 |
| 外部依赖 | 抖音专用 Edge（分享面板/聊天页）、`douyin-mcp` 只读视频搜索、DeepSeek Flash 模型（聊天/改写/分类/评审） |

## 3. 业务能力地图（插电式槽位）

| 业务槽位 | 用户怎么说（示例） | 细分支 | 槽位参数 | 机器人动作 | 数据来源/输出 |
|---|---|---|---|---|---|
| **普通聊天** `chat` | “在吗”“今天好累”“你看过这个视频吗” | smalltalk/question/continue | — | 交给原聊天 Agent（人格+记忆+历史） | 原模型 `deepseek-official/deepseek-flash`；不走改写/分类时零额外调用 |
| **分享视频** `share_video` | “给我分享个王者荣耀视频”“来点猫咪视频”“再来一个”“换成搞笑的”“把那个狗狗视频发我”“刚才那个再发一下” | by_keyword / random / more / by_link | keyword / url / item_id | 只读关键词搜索（或解析链接/最近视频）→ 发原生卡片 + 一句短 caption；`verified` 账本记录 | `intent.share.lastKeyword` / `douyin.share.recent` / `douyin.cardDelivery.*`；搜索桥 `douyin-mcp` |
| **看私信** `list_dms` | “看看私信”“谁找我”“有没有新消息” | recent / unread / by_contact | contact / limit | 读取本地会话归档/收件箱 → 直接文字摘要（主人显示“主人/你”，优先最新用户一句；未读不暴露技术缺口） | `chat-archive.db chat_text`、`soul.db douyin_inbox / gap` |
| **看对话栏消息** `conversation_messages` | “看一下这个对话栏里面有哪些消息”“刚才聊了什么”“看一下和张三的聊天记录” | recent / search / by_contact | contact / keyword / limit | 读取当前/指定会话最近消息或关键词匹配；**过滤长助手回复**避免旧列表嵌套，提示折叠数量 | `chat-archive.db chat_text` |
| **看收藏** `favorites` | “看看收藏”“收藏的视频”“收藏的表情包” | all / video / sticker | kind | 读取本地收藏记录/表情包 → 直接文字摘要；空收藏给自然空状态说明 | `soul.db douyin_seen.collected=1`、`StickerBox.list()` |
| **功能菜单** `help` | “你能做什么”“有哪些功能”“你都会些什么功能” | menu | — | 返回一句话能力清单+使用示例（由槽位元数据自动生成） | 注册表自动生成，新增槽位自动出现 |

> 所有槽位都遵循统一结构：`意图 → 分支 → 槽位 → 动作`；新增业务只需增加一个槽位插件（见 §6），无需改路由核心或手写三份提示词/菜单。

## 4. 关键业务流程

### 4.1 入站与分流（主人私聊）
```
主人发消息
 → 抖音专用 Edge 收到 push/轮询 → douyin_inbox 入库（平台消息号优先去重）
 → gateway-media 校验身份/主人/暂停/超时/trusted
 → 未通过：只记记忆，不回复；通过：
     → 路由（本次插电式核心）
        1) 问题改写（仅指代/省略线索触发）
        2) 意图识别（槽位规则优先；规则未命中且带提示线索才调分类 LLM；兜底 chat）
        3) 槽位动作：直接文字回复 / 原生视频卡片 / 回退原 Agent
        4) 归档用户原话+已发回复，inbox done
```
- **问题改写**：
  - 例子：`第二个`（历史：1. 猫咪 2. 狗狗）→ `再分享一个狗狗视频`；`换成搞笑的` → 确定性 `再分享一个搞笑的视频`；`刚才那个再发一下` → 带最近视频链接的 `再分享一次这个视频 https://...`。
  - 无指代/省略的自包含消息（“你好”“看看私信”“给我分享个猫咪视频”）直接跳过改写，零额外模型调用。
  - 改写结果只用于选槽位/填槽；归档保留用户原文。
- **安全/兜底**：改写/分类超时（3s/4s）、非法 JSON、低置信度、编造链接 → 回退原句或 `chat`；槽位执行异常 → 回退原 Agent。

### 4.2 分享视频流程
1. 识别指令/上下文依赖（关键词、随机、续发、链接、重发）。
2. `by_keyword`/`random`/`more`：调用只读搜索（返回 6 条）→ 选最近未发过的作品（过滤 `douyin.share.recent`）→ 记录 `lastKeyword`、`share.recent`、caption 计数。
3. `by_link`：解析作品 ID/短链；解析失败退回原链接交给适配器。
4. 发送：`sendDouyin(url + "\n\n" + caption)` → 原生分享面板发卡片，再发短 caption；账本验证 `verified`；scope 使用完整 `messageId` 保证“再发一下”是新的投递。
5. 失败：卡片降级/未确认会记录 warn；失败文案返回用户（待改进：错误文案去技术化/接 outbox）。

### 4.3 查看类流程（私信/对话/收藏）
- 数据只读本地归档/收件箱/收藏存储，不发任何外部请求。
- 设计原则（易用性）：用自然口语、避免系统术语（如“读取缺口/本地未记录”不再直出）、长回复折叠不嵌套、显示最近会话数/谁的摘要。
- 边界：只能看到本地已有归档/记录，不是抖音服务端实时全量列表。

## 5. 业务质量与现状（严格评测 v2）
- 严格基线（`baseline/strict-v2`）：**FAIL**，综合 79.0/100（C，封顶；原始 86.1）、RQS 75.4（D）；未过：chat/direct/share 时延门槛、RQS<85、raw<90。
- 探索分支 batch1（回复优化）：RQS **75.4→84.3（+8.9）**、raw **86.1→89.8（+3.7）**，截断/递归堆叠 2→0，但性能门槛与 RQS<85 仍使总评 FAIL。
- 当前分项（探索后）：回复质量 84.3 / 理解 100 / 性能 84.5 / 可靠性 100；回复维度：意图 77.1、事实动作 87.5、自然口语 78.1、清晰 87.5、安全 100。
- 主要业务短板（按优先级）：
  1. **性能**：聊天 P50 4.266/P90 4.965（目标 ≤3/4.5）；直接槽位 P90 3.638（≤3）；分享卡片 P50 26.374/P90 27.836（≤20/25）。
  2. **回复质量**：`dms_recent` 55（模板抬头/主人标记已改，仍可更自然）、`conversation_recent` 72.5（折叠说明偏系统化）、`dms_unread` 82.5（“待处理”略任务化）、卡片配文自然度波动。
  3. **可用性**：直接回复失败未接 outbox；错误信息可能暴露内部错误；状态型 live 用例历史污染影响对比。
- 业务底线保持：权限仅主人、发送回读、卡片 verified、防重复、防编造 URL、严格评测门禁。

## 6. 业务扩展方式（插电式）
新增一个业务能力（例如“查天气/看待办/查日程”）：
1. 在 `lib/intents/slots/<new>.js` 写槽位插件：
   - 业务元数据：`id/label/description/branches/slots/action`；
   - 分类器片段：`classifierBlock/classifierRules`；
   - 提示关键词：`llmHints`；
   - 菜单：`helpLabel/helpExample`；
   - 规则快匹配：`matchRules(text)`；
   - 执行：`handle(decision, ctx, m, cfg, convId)`（通过 `ctx` 访问数据/发送/归档）。
2. 加入 `lib/intents/slots/index.js` 的 `builtInSlots`，或在调用处 `createIntentRouter({ ..., extraSlots: [newSlot] })` 注入。
3. 无需改动：`intent-router.js` 核心、分类提示词（自动拼装）、意图清单（自动生成）、帮助菜单（自动出现）、分发 switch（注册表自动路由）。
4. 验收：单测/离线金标 → L4 安全 → L5 真实 LLM → live 用例 → 回复评分/严格记分卡；只有分数提高且门槛通过才保留。

## 7. 技术/评测索引
- 技术架构：`docs/TECH_ARCHITECTURE.md`
- 代码审查报告：`docs/CODE_REVIEW_PLUGGABLE.md`
- 评测框架与严格指标：`E:\agentwork\fish-soul-tests\EVAL_FRAMEWORK.md`
- 最新记分卡：`E:\agentwork\fish-soul-tests\eval\SCORECARD.md`、`score-history.json`
- 探索记录：`E:\agentwork\fish-soul-tests\EXPLORATION_NOTES.md`
