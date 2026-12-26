/** 问题改写：结合会话历史消解指代/补全省略；只对带指代/省略线索的句子触发。 */
import { QUERY_REWRITE_PROMPT } from './prompts.js';
import {
	SHARE_CMD_RE, MORE_RE, SWITCH_TOPIC_RE, URL_ID_RE, SHORT_URL_RE, REWRITE_CUE_RE, REWRITE_SKIP_RE
} from './matchers.js';

const REWRITE_TIMEOUT_MS = 3000;

/** 只有带有省略/指代/上下文线索的句子才需要先做问题改写；自包含命令和普通问候跳过。 */
export function needsQueryRewrite(text) {
	const t = String(text ?? '').trim();
	if (t === '') return false;
	// 自包含的分享命令（明确带“视频”或链接）不付改写延迟
	if (SHARE_CMD_RE.test(t)) {
		const pref = SHARE_CMD_RE.exec(t);
		const rest = t.slice(pref ? pref[0].length : 0);
		if ((/视频/.test(rest) && !/^的/.test(rest)) || URL_ID_RE.test(t) || SHORT_URL_RE.test(t)) return false;
	}
	// 明确的看私信/看收藏命令
	if (/^(?:看看?|查查?|看一下)?\s*(?:我的)?(?:私信|收藏)/u.test(t) && !/那个|刚才|第[一二三四五六七八九十两\d]+个/.test(t)) return false;
	// 自包含的对话记录/菜单命令
	if (REWRITE_SKIP_RE.test(t) && !/第[一二三四五六七八九十两\d]+个|那个/.test(t)) return false;
	return REWRITE_CUE_RE.test(t);
}

export function parseRewritePayload(raw) {
	if (typeof raw !== 'string' || raw.trim() === '') return null;
	const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
	const m = /\{[\s\S]*\}/.exec(s);
	if (m === null) return null;
	try {
		const data = JSON.parse(m[0]);
		if (data === null || typeof data !== 'object') return null;
		const confidence = Number(data.confidence ?? 0);
		const rewritten = String(data.rewritten ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
		return { needRewrite: data.need_rewrite === true, rewritten, confidence: Number.isFinite(confidence) ? confidence : 0 };
	} catch {
		return null;
	}
}

/** 改写结果里若出现链接，必须是原消息/历史/状态里真实出现过的（防模型编造视频链接）。 */
export function rewriteUrlsSafe(rewritten, source, text) {
	const src = `${source}\n${text}`;
	const urls = String(rewritten).match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
	for (const raw of urls) {
		const u = raw.replace(/[，。,.!！?？、）)】\]》>]+$/u, '');
		const id = /(?:douyin\.com|iesdouyin\.com)\/(?:video|note)\/(\d{8,20})/i.exec(u)?.[1];
		if (id && src.includes(id)) continue;
		const short = /v\.douyin\.com\/([A-Za-z0-9_-]+)/i.exec(u)?.[1];
		if (short && src.includes(short)) continue;
		if (src.includes(u)) continue;
		return false;
	}
	// 不带协议头的短链也要校验，防改写模型编造 v.douyin.com/xxx
	const shorts = String(rewritten).match(/(?:https?:\/\/)?v\.douyin\.com\/[A-Za-z0-9_-]+/gi) ?? [];
	for (const raw of shorts) {
		const code = /v\.douyin\.com\/([A-Za-z0-9_-]+)/i.exec(raw)?.[1] ?? '';
		if (code !== '' && src.includes(code)) continue;
		if (src.includes(raw)) continue;
		return false;
	}
	return true;
}

export async function rewriteByLlm(text, { history, state }, callLlm) {
	const prompt = QUERY_REWRITE_PROMPT
		.replace('<last_video_url>', () => state.lastVideoUrl || '（无）')
		.replace('<last_keyword>', () => state.lastKeyword || '（无）')
		.replace('<history>', () => history || '（无）')
		.replace('<msg>', () => String(text ?? '').replace(/\s+/g, ' ').slice(0, 300));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), REWRITE_TIMEOUT_MS);
	timer.unref?.();
	try {
		const raw = await callLlm(prompt, { maxTokens: 220, signal: controller.signal });
		const data = parseRewritePayload(raw);
		if (data === null) return null;
		const source = `${history}\n${state.lastVideoUrl || ''}\n${state.lastKeyword || ''}`;
		if (!data.needRewrite || data.confidence < 0.6 || data.rewritten === '' || data.rewritten === text) {
			return { needRewrite: false, rewritten: text, confidence: data.confidence };
		}
		if (!rewriteUrlsSafe(data.rewritten, source, text)) {
			return { needRewrite: false, rewritten: text, confidence: data.confidence, rejectedUrl: true };
		}
		return { needRewrite: true, rewritten: data.rewritten, confidence: data.confidence };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** 绑定上下文后暴露 rewrite(text, channelId)。 */
export function createQueryRewrite(ctx) {
	return async function rewriteQuery(text, channelId) {
		const base = { applied: false, needRewrite: false, rewritten: text, method: 'skip', confidence: 1 };
		if (!needsQueryRewrite(text)) return base;
		// 确定性的状态改写：刚分享过某主题视频，“再来一个/换一个”直接补成自包含请求
		if (MORE_RE.test(text)) {
			const state = ctx.shareState();
			if (state.lastKeyword !== '') {
				return { applied: true, needRewrite: true, rewritten: `再分享一个${state.lastKeyword}视频`, method: 'state', confidence: 0.99 };
			}
		}
		// 常见省略：“换成搞笑的 / 换成猫咪的” → 再分享一个<主题>视频（确定性补全，不赌 LLM 稳定性）
		const switched = SWITCH_TOPIC_RE.exec(text);
		if (switched !== null) {
			const topic = String(switched[1] ?? '').trim();
			if (topic !== '' && !/^(?:视频|抖音|主题|那个|这个|刚才|它|它们|什么|啥)$/u.test(topic) && !/视频/.test(topic)) {
				return { applied: true, needRewrite: true, rewritten: `再分享一个${topic}的视频`, method: 'state', confidence: 0.97 };
			}
		}
		const history = ctx.recentHistoryText(channelId, 6);
		if (history === '') return { ...base, method: 'no_history' };
		const state = ctx.shareState();
		const rw = await rewriteByLlm(text, { history, state }, ctx.callLlm);
		if (rw === null) return { ...base, method: 'llm_failed' };
		if (!rw.needRewrite) return { ...base, needRewrite: false, rewritten: text, method: 'llm_unchanged', confidence: rw.confidence };
		return { applied: rw.rewritten !== text, needRewrite: true, rewritten: rw.rewritten || text, method: 'llm', confidence: rw.confidence };
	};
}
