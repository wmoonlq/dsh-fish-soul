/**
 * 抖音发送降险护栏（2026-12-27）
 *
 * 背景：个人号 + 非官方通道做自动回复，平台按行为做风控（8610 / 静默吞消息）。
 * 这里只做「降低触发概率」的护栏，**不保证不会被风控、也绕不过平台限制**：
 *   1. 限流：最近 24 小时条数上限、最近 1 小时条数上限、两次发送最小间隔；
 *   2. 内容去重：跟最近发过的内容做字符二元组相似度比对，太像时用 LLM 换一种说法；
 *   3. 自动冷却：连续 N 次「发出去了但回读不到（疑似被吞）」后冷却一段时间，期间不发送。
 *
 * 配置在 `douyin.risk`（默认关闭，需在 fish-soul-config.json 显式打开；
 * 默认关闭是为了不改变老测试 / 老用户的发送语义）。
 * 状态存在 soul.db 的 kv 表 `douyin.risk.state`，重启不丢。
 */
import { getKv, setKv } from './db.js';

/** soul.db kv 里存状态用的 key。 */
export const DOUYIN_RISK_KV = 'douyin.risk.state';

/** 配置缺省值（与 config-platforms.js 的 schema 默认值一致）。 */
export const DOUYIN_RISK_DEFAULTS = Object.freeze({
	enabled: false,
	// 频率限制默认全关（0 = 不限）。用户明确不要「按条数拦回复」；内容去重才是主护栏。
	maxPerDay: 0,
	maxPerHour: 0,
	minGapMs: 0,
	delayMinMs: 0,
	delayMaxMs: 0,
	dedupeWindowHours: 168,
	dedupeLimit: 120,
	similarityThreshold: 0.65,
	minDedupeChars: 6,
	rewriteOnDuplicate: true,
	cooldownHours: 0,
	unconfirmedToCooldown: 0
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const numOr = (v, def, min = 0) => {
	const n = Number(v);
	return Number.isFinite(n) ? Math.max(min, n) : def;
};

/** 把 douyin.risk 配置归一成带默认值的形状（绝不抛错）。 */
export function douyinRiskConfig(raw) {
	const r = raw !== null && typeof raw === 'object' ? raw : {};
	const d = DOUYIN_RISK_DEFAULTS;
	const delayMinMs = numOr(r.delayMinMs, d.delayMinMs);
	return {
		enabled: r.enabled === true,
		maxPerDay: Math.floor(numOr(r.maxPerDay, d.maxPerDay, 0)),
		maxPerHour: Math.floor(numOr(r.maxPerHour, d.maxPerHour, 0)),
		minGapMs: Math.floor(numOr(r.minGapMs, d.minGapMs)),
		delayMinMs: Math.floor(delayMinMs),
		delayMaxMs: Math.floor(Math.max(delayMinMs, numOr(r.delayMaxMs, d.delayMaxMs))),
		dedupeWindowHours: numOr(r.dedupeWindowHours, d.dedupeWindowHours),
		dedupeLimit: Math.floor(numOr(r.dedupeLimit, d.dedupeLimit, 1)),
		similarityThreshold: Math.min(1, Math.max(0, numOr(r.similarityThreshold, d.similarityThreshold))),
		minDedupeChars: Math.floor(numOr(r.minDedupeChars, d.minDedupeChars, 1)),
		rewriteOnDuplicate: r.rewriteOnDuplicate !== false,
		cooldownHours: numOr(r.cooldownHours, d.cooldownHours),
		// 0 = 不自动冷却（默认）；用户明确不要「自己给自己上锁」
		unconfirmedToCooldown: Math.floor(numOr(r.unconfirmedToCooldown, d.unconfirmedToCooldown, 0))
	};
}

/** 相似度比较用的归一化文本：去链接、去标点空白、小写。 */
export function normRiskText(text) {
	return String(text ?? '')
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/[^\u4e00-\u9fff\u3400-\u4dbfa-z0-9]/g, '');
}

/** 字符二元组 Dice 相似度（0~1）；包含关系或完全相同按 1。 */
export function textSimilarity(a, b) {
	const x = normRiskText(a);
	const y = normRiskText(b);
	if (x === '' || y === '') return x === y ? 1 : 0;
	if (x === y || x.includes(y) || y.includes(x)) return 1;
	if (x.length < 2 || y.length < 2) return 0;
	const grams = (s) => {
		const m = new Map();
		for (let i = 0; i < s.length - 1; i++) {
			const g = s.slice(i, i + 2);
			m.set(g, (m.get(g) ?? 0) + 1);
		}
		return m;
	};
	const gx = grams(x);
	const gy = grams(y);
	let common = 0;
	for (const [g, n] of gx) {
		const m = gy.get(g);
		if (m) common += Math.min(n, m);
	}
	const total = Math.max(0, x.length - 1) + Math.max(0, y.length - 1);
	return total > 0 ? (2 * common) / total : 0;
}

/** 文本按空行拆成气泡（和抖音适配器的拆法一致：NL 拆开，每段一条）。 */
export function splitRiskBubbles(text) {
	return String(text ?? '').split(/\n{2,}/).map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * 待发文本的每个气泡 vs 历史气泡，找最大相似度。
 * 太短的气泡（归一化后 < minChars，像“在/嗯/好”）天然会重复，不参与查重。
 */
function bestBubbleMatch(bubbles, history, minChars) {
	let best = null;
	for (const b of bubbles) {
		if (normRiskText(b).length < minChars) continue;
		for (const h of history) {
			const sim = textSimilarity(b, h.text);
			if (best === null || sim > best.sim) best = { sim, text: h.text, bubble: b };
		}
	}
	return best;
}

function emptyState() {
	return { sends: [], texts: [], cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 };
}

/** 读状态；过了冷却期自动清掉冷却与连败计数。 */
export function loadDouyinRiskState(db) {
	try {
		const raw = getKv(db, DOUYIN_RISK_KV, null);
		const s = raw !== null && typeof raw === 'object' ? raw : {};
		const now = Date.now();
		const st = {
			sends: Array.isArray(s.sends) ? s.sends.map(Number).filter((n) => Number.isFinite(n)) : [],
			texts: Array.isArray(s.texts)
				? s.texts.filter((x) => x && Number.isFinite(Number(x.t)) && typeof x.text === 'string').map((x) => ({ t: Number(x.t), text: String(x.text) }))
				: [],
			cooldownUntil: Number(s.cooldownUntil) || 0,
			cooldownReason: String(s.cooldownReason ?? ''),
			unconfirmedStreak: Math.max(0, Math.floor(Number(s.unconfirmedStreak) || 0))
		};
		if (st.cooldownUntil > 0 && st.cooldownUntil <= now) {
			st.cooldownUntil = 0;
			st.cooldownReason = '';
			st.unconfirmedStreak = 0;
		}
		return st;
	} catch {
		return emptyState();
	}
}

export function saveDouyinRiskState(db, st) {
	try {
		setKv(db, DOUYIN_RISK_KV, st);
		return true;
	} catch {
		return false;
	}
}

/** 手动重置（设置页 / 脚本在确认恢复后用）。 */
export function resetDouyinRiskState(db) {
	return saveDouyinRiskState(db, emptyState());
}

/** 发给设置页 / 诊断用的状态摘要。 */
export function douyinRiskSummary(db) {
	const st = loadDouyinRiskState(db);
	const now = Date.now();
	const day = st.sends.filter((t) => now - t < DAY_MS).length;
	const hour = st.sends.filter((t) => now - t < HOUR_MS).length;
	return {
		cooldownUntil: st.cooldownUntil,
		cooldownReason: st.cooldownReason,
		cooldownLeftMin: st.cooldownUntil > now ? Math.ceil((st.cooldownUntil - now) / 60_000) : 0,
		last24h: day,
		lastHour: hour,
		unconfirmedStreak: st.unconfirmedStreak
	};
}

export class DouyinRiskGuard {
	/**
	 * @param {object} deps
	 * @param {() => any} deps.db 取 soul.db 句柄（可能为空：老测试手搓 this）
	 * @param {() => any} deps.getConfig 取整份插件配置（读 douyin.risk）
	 * @param {((prompt: string, opts?: object) => Promise<any>) | null} [deps.callLlm] 去重改写用的 LLM
	 * @param {(level: string, msg: string) => void} [deps.log]
	 * @param {(ms: number) => Promise<void>} [deps.sleep]
	 */
	constructor({ db, getConfig, callLlm = null, log = () => {}, sleep = null, rewriteTimeoutMs = 10000 }) {
		this.dbOf = typeof db === 'function' ? db : () => db;
		this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
		this.callLlm = typeof callLlm === 'function' ? callLlm : null;
		this.log = typeof log === 'function' ? log : () => {};
		this.sleep = typeof sleep === 'function' ? sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
		this.rewriteTimeoutMs = Number(rewriteTimeoutMs) || 10000;
	}

	cfg() {
		try {
			return douyinRiskConfig((this.getConfig()?.douyin ?? {}).risk);
		} catch {
			return douyinRiskConfig({});
		}
	}

	/**
	 * 发送前：冷却 / 限流检查 + 随机延迟 + 内容查重（太像时改写）。
	 * 任何异常都按「放行原文」处理（降险不能把正常回复卡死）。
	 * @param {string} text
	 * @param {{ dedupe?: boolean }} [opts] dedupe=false 时只做冷却/限流/等待（卡片分享这类没有文本可改写）
	 * @returns {Promise<{allow: boolean, text: string, rewritten: boolean, reason: string, waitedMs: number, similarity?: number}>}
	 */
	async prepare(text, opts = {}) {
		const cfg = this.cfg();
		const out = { allow: true, text, rewritten: false, reason: '', waitedMs: 0 };
		if (!cfg.enabled) return out;
		const db = this.dbOf();
		if (!db) return out; // 没库可记（手搓测试）就不拦
		const now = Date.now();
		const st = loadDouyinRiskState(db);

		// ① 冷却中：直接不发送
		if (st.cooldownUntil > now) {
			const left = Math.ceil((st.cooldownUntil - now) / 60_000);
			out.allow = false;
			out.reason = `账号发送冷却中（还剩 ${left} 分钟：${st.cooldownReason || '风控'}）`;
			return out;
		}

		// ② 窗口上限（maxPerDay / maxPerHour 为 0 = 不限；默认不限，不按条数拦回复）
		const day = st.sends.filter((t) => now - t < DAY_MS);
		const hour = day.filter((t) => now - t < HOUR_MS);
		if (cfg.maxPerDay > 0 && day.length >= cfg.maxPerDay) {
			out.allow = false;
			out.reason = `24 小时内已发 ${day.length} 条（上限 ${cfg.maxPerDay}），暂停发送`;
			return out;
		}
		if (cfg.maxPerHour > 0 && hour.length >= cfg.maxPerHour) {
			out.allow = false;
			out.reason = `1 小时内已发 ${hour.length} 条（上限 ${cfg.maxPerHour}），暂停发送`;
			return out;
		}

		// ③ 最小间隔 + 随机拟人延迟（先等，不占其他资源）
		const last = day.length > 0 ? Math.max(...day) : 0;
		const gapWait = last > 0 ? Math.max(0, cfg.minGapMs - (now - last)) : 0;
		let jitter = cfg.delayMinMs;
		if (cfg.delayMaxMs > cfg.delayMinMs) jitter += Math.random() * (cfg.delayMaxMs - cfg.delayMinMs);
		const wait = Math.floor(Math.max(gapWait, jitter));
		if (wait > 0) {
			out.waitedMs = wait;
			await this.sleep(wait).catch(() => undefined);
		}

		// ④ 内容查重（气泡级）：任一气泡和历史气泡太像就换种说法（改写失败保持原文，不拦回复）
		const recent = st.texts.filter((x) => now - x.t < cfg.dedupeWindowHours * HOUR_MS).slice(-cfg.dedupeLimit);
		if (opts.dedupe !== false && recent.length > 0 && String(text ?? '').trim() !== '') {
			const bubbles = splitRiskBubbles(text);
			const best = bestBubbleMatch(bubbles, recent, cfg.minDedupeChars);
			if (best !== null && best.sim >= cfg.similarityThreshold) {
				out.similarity = Number(best.sim.toFixed(2));
				const why = `与最近发过的内容太像（相似度 ${out.similarity}）`;
				if (cfg.rewriteOnDuplicate && this.callLlm !== null) {
					let rewritten = null;
					for (let attempt = 1; attempt <= 2; attempt++) {
						const rw = await this.rewrite(text, best.text, attempt).catch(() => null);
						if (rw === null || normRiskText(rw) === normRiskText(text)) continue;
						// 改写后还要再跟历史比一遍（换汤不换药不算）
						const again = bestBubbleMatch(splitRiskBubbles(rw), recent, cfg.minDedupeChars);
						if (again === null || again.sim < cfg.similarityThreshold) { rewritten = rw; break; }
					}
					if (rewritten !== null) {
						out.text = rewritten;
						out.rewritten = true;
						out.reason = `${why}，已改写`;
					} else {
						out.reason = `${why}，改写失败按原文发`;
					}
				} else {
					out.reason = `${why}，未改写`;
				}
			}
		}
		return out;
	}

	/**
	 * 内容查重命中后用 LLM 换一种说法；超时/失败返回 null。
	 * @param {string} text 原回复
	 * @param {string} similarText 历史里太像的那条气泡
	 * @param {number} [attempt] 第几次尝试（第二次会强调必须换掉句子结构和用词）
	 */
	async rewrite(text, similarText, attempt = 1) {
		if (this.callLlm === null) return null;
		const lines = [
			'你是「鱼」，正在抖音私信里和熟人打字聊天。',
			'下面这句回复跟最近发过的内容太像了，请换一种说法，保持原意、信息和口语语气，长度差不多。',
			'若原文有链接、图片标记、语音标记、列表信息，必须原样保留。',
			'只输出改写后的回复正文，不要解释、不要加引号、不要 Markdown，也别加新的事实。',
		];
		if (attempt > 1) lines.push('注意：上一次改写还是太像，这次必须换掉句子结构和用词，别只改标点或换个语气词。');
		lines.push('', `最近发过的：${String(similarText).slice(0, 300)}`, `本次回复：${String(text).slice(0, 300)}`);
		const prompt = lines.join('\n');
		const ac = new AbortController();
		let timer = null;
		try {
			const reply = await Promise.race([
				Promise.resolve(this.callLlm(prompt, { maxTokens: 400, signal: ac.signal })),
				new Promise((_, reject) => {
					timer = setTimeout(() => { ac.abort(); reject(new Error('rewrite timeout')); }, this.rewriteTimeoutMs);
					timer.unref?.();
				}),
			]);
			if (reply === null || reply === undefined) return null;
			const cleaned = String(reply).trim()
				.replace(/^(?:改写|重写|回复)[:：]\s*/, '')
				.replace(/^["“「](.*)["”」]$/s, '$1')
				.trim();
			if (cleaned === '' || /^\s*\[(不回|沉默|skip)\]/i.test(cleaned)) return null;
			if ([...cleaned].length > [...String(text)].length * 2 + 20) return null;
			// 链接是事实，不能改写丢：原文里出现的 URL 必须原样保留
			const urls = String(text).match(/https?:\/\/\S+/g) ?? [];
			if (urls.some((u) => !cleaned.includes(u))) return null;
			return cleaned;
		} catch {
			return null;
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	/**
	 * 发送后记账：时间戳、文本历史、未确认连败 → 触发冷却。
	 * @param {string} text 实际发出去的文本
	 * @param {{ok?: boolean, delivered?: boolean}} result adapter 的返回
	 */
	record(text, result) {
		const cfg = this.cfg();
		if (!cfg.enabled) return;
		const db = this.dbOf();
		if (!db) return;
		const now = Date.now();
		const st = loadDouyinRiskState(db);
		st.sends = st.sends.filter((t) => now - t < DAY_MS);
		// 一次 sendDouyin 可能拆成多条气泡（parts）：按实际气泡数计数，限流才算得准
		const bubbles = Math.max(1, Array.isArray(result?.parts) ? result.parts.length : 1);
		for (let i = 0; i < bubbles; i++) st.sends.push(now);
		if (st.sends.length > 500) st.sends = st.sends.slice(-500);
		// 按气泡存历史：发出去时是几条消息，历史里就是几条
		const cleanBubbles = splitRiskBubbles(text).map((b) => b.slice(0, 600));
		if (cleanBubbles.length > 0) {
			st.texts = st.texts.filter((x) => now - x.t < cfg.dedupeWindowHours * HOUR_MS);
			for (const b of cleanBubbles) st.texts.push({ t: now, text: b });
			if (st.texts.length > cfg.dedupeLimit) st.texts = st.texts.slice(-cfg.dedupeLimit);
		}
		const ok = result?.ok === true;
		const delivered = result?.delivered === true;
		if (delivered) {
			st.unconfirmedStreak = 0;
		} else if (ok) {
			// ok 但没回读到：大概率被风控吞了（也可能是回读抖动）→ 连败到阈值就冷却（阈值为 0 时不自动冷却）
			st.unconfirmedStreak += 1;
			if (cfg.unconfirmedToCooldown > 0 && st.unconfirmedStreak >= cfg.unconfirmedToCooldown) {
				st.cooldownUntil = now + cfg.cooldownHours * HOUR_MS;
				st.cooldownReason = `连续 ${st.unconfirmedStreak} 次发送后回读不到（疑似被风控吞消息）`;
				st.unconfirmedStreak = 0;
				this.log('warn', `[fish-soul] 抖音发送自动冷却 ${cfg.cooldownHours} 小时：${st.cooldownReason}`);
			}
		}
		saveDouyinRiskState(db, st);
	}
}
