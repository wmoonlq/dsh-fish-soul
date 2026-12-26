/**
 * 抖音私聊意图路由核心（编排层，薄模块）：
 *   问题改写 → 槽位规则匹配 → 轻量分类模型兜底 → 槽位动作执行/chat 回退。
 *
 * 业务能力全部位于 lib/intents/slots/*（插电式槽位插件）：
 *   - 新增业务：新建槽位文件（metadata + matchRules + handle），通过 createIntentRouter({ extraSlots: [slot] }) 注入，
 *     意图清单 / 分类器提示词 / 帮助菜单 / 规则路由 / 动作分发会自动包含它，不需要改本文件。
 *   - 本文件只保留编排、错误边界、兜底聊天回退与对外兼容导出。
 */
import { createSlotRegistry } from './intents/registry.js';
import { builtInSlots } from './intents/slots/index.js';
import { buildIntentSpec, buildIntentClassifierPrompt, QUERY_REWRITE_PROMPT } from './intents/prompts.js';
import { classifyText } from './intents/classifier.js';
import { createQueryRewrite } from './intents/query-rewrite.js';
import { createContext } from './intents/context.js';
import { oneLine } from './intents/util.js';

export { createSlotRegistry } from './intents/registry.js';
export { builtInSlots } from './intents/slots/index.js';
export { QUERY_REWRITE_PROMPT };

const DEFAULT_REGISTRY = createSlotRegistry(builtInSlots);

/** 默认内置槽位的意图清单（单一事实来源由槽位元数据生成；传 extraSlots 时以 router.spec 为准）。 */
export const INTENT_SPEC = buildIntentSpec(DEFAULT_REGISTRY);

/** 默认内置槽位的分类器提示词（由槽位 classifierBlock/classifierRules 自动拼装）。 */
export const INTENT_CLASSIFIER_PROMPT = buildIntentClassifierPrompt(DEFAULT_REGISTRY);

/** 兼容旧测试/调试：默认槽位规则快匹配。 */
export function classifyByRules(text) {
	return DEFAULT_REGISTRY.matchRules(text);
}

export function createIntentRouter(deps) {
	const extraSlots = Array.isArray(deps?.extraSlots) ? deps.extraSlots : [];
	const registry = createSlotRegistry([...builtInSlots, ...extraSlots]);
	const spec = buildIntentSpec(registry);
	const prompt = buildIntentClassifierPrompt(registry);
	const ctx = createContext(deps, registry);
	const rewriteQuery = createQueryRewrite(ctx);
	const classify = (text) => classifyText(text, { registry, callLlm: deps.callLlm, prompt });

	return {
		spec,
		prompt,
		queryRewritePrompt: QUERY_REWRITE_PROMPT,
		registry,
		rewrite: (text, channelId) => rewriteQuery(String(text ?? '').trim(), channelId),
		classify,
		async route(m, cfg) {
			const text = String(m?.text ?? '').trim();
			if (text === '' || m?.userId !== cfg?.masterUid) return { handled: false, intent: 'chat' };
			// 1) 问题改写：仅对带指代/省略的句子，用会话历史补全成自包含请求
			const rw = await rewriteQuery(text, m.channelId).catch((error) => {
				deps.log?.('warn', `[fish-soul] 问题改写失败，按原句路由：${String(error instanceof Error ? error.message : error)}`);
				return { applied: false, needRewrite: false, rewritten: text, method: 'error', confidence: 0 };
			});
			const routingText = rw.applied ? rw.rewritten : text;
			if (rw.applied) deps.log?.('info', `[fish-soul] 问题改写（${rw.method} ${Number(rw.confidence || 0).toFixed(2)}）：${oneLine(text, 40)} → ${oneLine(routingText, 80)}`);
			// 2) 意图识别 + 槽位：用改写后的自包含请求
			const decision = await classify(routingText);
			if (!decision || decision.intent === 'chat') {
				return { handled: false, intent: 'chat', decision, rewrite: rw.applied ? { method: rw.method, rewritten: routingText } : undefined };
			}
			const convId = await ctx.convOf();
			if (!/^0:1:\d+:\d+$/.test(String(convId ?? '').trim())) {
				return { handled: false, intent: decision.intent, reason: 'conv_not_ready', rewrite: rw.applied ? { method: rw.method, rewritten: routingText } : undefined };
			}
			deps.log?.('info', `[fish-soul] 意图路由 ${decision.intent}/${decision.branch}（${decision.by}${decision.confidence ? ` ${Number(decision.confidence).toFixed(2)}` : ''}${rw.applied ? ` · 改写:${rw.method}` : ''}）：${oneLine(routingText, 60)}`);
			const channelId = m.channelId;
			const userWho = String(cfg.masterName || m.nickname || '/reload');
			// 3) 槽位动作分发（插电式：只找已注册槽位的 handle，不再写死 switch）
			let result;
			try {
				const slot = registry.get(decision.intent);
				if (!slot || typeof slot.handle !== 'function') return { handled: false, intent: 'chat' };
				const raw = await slot.handle(decision, ctx, m, cfg, convId);
				result = typeof raw === 'string' ? { sent: false, replyText: raw } : (raw ?? { sent: false, replyText: '' });
			} catch (error) {
				deps.log?.('warn', `[fish-soul] 意图路由 ${decision.intent} 执行失败，回退模型：${String(error instanceof Error ? error.message : error)}`);
				return { handled: false, intent: decision.intent, error: String(error instanceof Error ? error.message : error) };
			}
			const replyText = String(result.replyText ?? '').trim();
			let sentOk = result.sent === true && result.ok !== false;
			if (result.sent !== true && replyText !== '') {
				const r = await ctx.sendText(channelId, cfg, convId, replyText);
				sentOk = r?.ok === true;
				if (!sentOk) deps.log?.('warn', `[fish-soul] 意图路由 ${decision.intent} 回复没发出去：${String(r?.error || r?.cardFailed || '')}`);
			}
			// 归档：用户这句 + 已发出的机器人回复（不重复塞进模型流程）
			ctx.archive(channelId, userWho, false, text);
			if (sentOk && replyText !== '') ctx.archive(channelId, ctx.botName(), true, replyText);
			return {
				handled: true, intent: decision.intent, branch: decision.branch, sent: sentOk,
				rewrite: rw.applied ? { method: rw.method, rewritten: routingText } : undefined
			};
		}
	};
}
