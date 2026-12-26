import {
	SHARE_CMD_RE, MORE_RE, URL_ID_RE, SHORT_URL_RE, extractShareKeyword
} from '../matchers.js';
import { oneLine, shareScopeOf } from '../util.js';
import { searchVideos } from '../share-search.js';

const SHARE_TOPICS = ['搞笑', '萌宠', '美食', '游戏', '旅行', '生活'];
const SHARE_CAPTIONS = ['这个给你看看', '刷到这个不错', '喏，看看这个', '刚刷到的，给你看看'];

/** 分享视频槽位：规则识别 → 关键词/链接/续发分支 → 搜索并发送原生卡片（带交付账本范围）。 */
export const shareVideoSlot = {
	id: 'share_video',
	label: '分享视频',
	description: '主人明确要求分享 / 推荐 / 找 / 搜 / 发一个抖音视频；直接搜索并发送原生卡片。',
	branches: {
		by_keyword: '有明确主题关键词（王者荣耀、猫咪、搞笑、美食……）',
		random: '没有指定主题（“随便分享个视频”“来点视频”）',
		more: '“再来一个 / 换一个” → 沿用上次关键词，没有就随机',
		by_link: '消息里有抖音视频链接或作品 ID'
	},
	slots: {
		keyword: '主题关键词，可空',
		url: '抖音链接，可空',
		item_id: '抖音作品 ID，可空'
	},
	action: 'share_video',
	specOrder: 1,
	promptOrder: 1,
	rulePriority: 20,
	classifierBlock: `1. share_video
   - by_keyword：明确要某个主题的视频。slots: {"keyword":"主题"}（如 王者荣耀/猫咪/搞笑/美食）
   - random：没指定主题，只要一个视频。slots: {}
   - more：再来一个/换一个。slots: {"keyword":"可选"}
   - by_link：给了抖音链接或作品 ID。slots: {"url":"链接","item_id":"数字ID"}`,
	classifierRules: [
		'- 只有明确要求分享/推荐/找/搜/发视频，才是 share_video；只是聊到视频、问剧情、问看法都是 chat。',
		'- “再来一个/换一个”在分享视频语境里是 share_video/more；否则是 chat。'
	],
	llmHints: ['视频', '抖音', '分享', '推荐', '再来一个', '换一个'],
	helpLabel: '分享视频',
	helpExample: '分享个猫咪视频',
	matchRules(text) {
		const t = String(text ?? '').trim();
		const urlId = URL_ID_RE.exec(t)?.[1] ?? '';
		const shortRaw = SHORT_URL_RE.exec(t)?.[0] ?? '';
		const shortUrl = shortRaw === '' ? '' : (/^https?:\/\//i.test(shortRaw) ? shortRaw : `https://${shortRaw}`);
		const sharePrefix = SHARE_CMD_RE.exec(t);
		if (SHARE_CMD_RE.test(t)) {
			const rest = t.slice(sharePrefix ? sharePrefix[0].length : 0);
			if (urlId !== '' || shortUrl !== '') {
				return { intent: 'share_video', branch: 'by_link', slots: { url: shortUrl || `https://www.douyin.com/video/${urlId}`, item_id: urlId }, confidence: 0.99, by: 'rule' };
			}
			if (/视频/.test(rest) && !/^的/.test(rest)) {
				const keyword = extractShareKeyword(rest);
				return keyword !== ''
					? { intent: 'share_video', branch: 'by_keyword', slots: { keyword }, confidence: 0.99, by: 'rule' }
					: { intent: 'share_video', branch: 'random', slots: {}, confidence: 0.99, by: 'rule' };
			}
		}
		if (MORE_RE.test(t)) {
			return { intent: 'share_video', branch: 'more', slots: {}, confidence: 0.96, by: 'rule' };
		}
		const moreWith = /^(?:再来一个|换一个|再找个|再搜个|再分享一个|再发一个)\s*([^\s，,。.!！?？]{1,20}?)\s*的?\s*$/u.exec(t);
		if (moreWith !== null) {
			const kw = String(moreWith[1] ?? '').replace(/的$/u, '').trim();
			if (kw !== '' && !/^(?:视频|抖音视频|看看)$/u.test(kw)) {
				return { intent: 'share_video', branch: 'by_keyword', slots: { keyword: kw.slice(0, 30) }, confidence: 0.93, by: 'rule' };
			}
		}
		if (/分享.{0,6}(?:抖音|视频).{0,6}(?:链接|https?:\/\/)/i.test(t) && (urlId !== '' || shortUrl !== '')) {
			return { intent: 'share_video', branch: 'by_link', slots: { url: shortUrl || `https://www.douyin.com/video/${urlId}`, item_id: urlId }, confidence: 0.97, by: 'rule' };
		}
		return null;
	},
	async handle(d, ctx, m, cfg, convId) {
		const gw = ctx.getGateway();
		const log = ctx.log;
		const channelId = m.channelId;
		const slots = d.slots ?? {};
		let itemId = String(slots.item_id ?? '').trim();
		let url = String(slots.url ?? '').trim();
		let keyword = String(slots.keyword ?? '').trim();
		// 链接分支：短链/无 ID 时先从文本再抠一次
		if (d.branch === 'by_link') {
			const idHit = URL_ID_RE.exec(`${url} ${m.text ?? ''}`)?.[1] ?? '';
			if (idHit !== '') { itemId = idHit; if (url === '') url = `https://www.douyin.com/video/${itemId}`; }
			if (url !== '' && !/^https?:\/\//i.test(url)) url = `https://${url}`;
			if (itemId === '' && url !== '') {
				try { itemId = String(await gw.douyinBrowser?.resolveShort?.(url) ?? ''); } catch { itemId = ''; }
				if (!/^\d{8,20}$/.test(itemId)) itemId = '';
			}
			if (!/^\d{8,20}$/.test(itemId)) {
				if (/^https:\/\/(?:www\.)?(?:douyin\.com|v\.douyin\.com|iesdouyin\.com)\//i.test(url)) {
					const caption = SHARE_CAPTIONS[Math.floor(Math.random() * SHARE_CAPTIONS.length)];
					const r = await gw.sendDouyin({ channel_id: channelId, title: `抖音·${cfg.masterName || '主人'}` }, `${url}\n\n${caption}`, [], convId, shareScopeOf(m));
					if (r?.ok === true) {
						if (r.cardFailed) log('warn', `[fish-soul] 意图路由分享卡片降级为文字/未确认：${String(r.cardFailed).slice(0, 120)}`);
						return { sent: true, ok: true, replyText: caption, cardFailed: r.cardFailed || '' };
					}
					return { sent: false, ok: false, replyText: `视频卡片没发出去：${oneLine(r?.error || r?.cardFailed || '发送失败', 60)}` };
				}
				return { sent: false, ok: false, replyText: '这个抖音链接我没认出来，换个链接试试。' };
			}
		}
		let title = '';
		let pickedId = itemId;
		if (!/^\d{8,20}$/.test(pickedId)) {
			const recentRaw = ctx.kvGet('douyin.share.recent', []);
			const recent = (Array.isArray(recentRaw) ? recentRaw : []).map(String);
			const lastKeyword = String(ctx.kvGet('intent.share.lastKeyword', '') || '');
			let topics = keyword;
			if (topics === '' && d.branch === 'more') topics = lastKeyword;
			if (topics === '') {
				const idx = Number(ctx.kvGet('intent.share.topicIndex', 0)) || 0;
				topics = SHARE_TOPICS[((idx % SHARE_TOPICS.length) + SHARE_TOPICS.length) % SHARE_TOPICS.length];
				ctx.kvSet('intent.share.topicIndex', idx + 1);
			}
			keyword = topics;
			const found = await searchVideos(keyword);
			if (found.ok !== true) {
				return { sent: false, ok: false, replyText: `视频没搜成：${oneLine(found.error || '搜索失败', 60)}` };
			}
			const items = Array.isArray(found.items) ? found.items : [];
			const pick = items.find((x) => x && /^\d{8,20}$/.test(String(x.item_id ?? '')) && !recent.includes(String(x.item_id)))
				|| items.find((x) => x && /^\d{8,20}$/.test(String(x.item_id ?? '')));
			if (!pick) return { sent: false, ok: false, replyText: `没搜到「${keyword}」相关的视频，换个关键词试试。` };
			pickedId = String(pick.item_id);
			title = String(pick.title ?? '').slice(0, 60);
			ctx.kvSet('intent.share.lastKeyword', keyword);
		}
		const count = Number(ctx.kvGet('intent.share.counter', 0)) || 0;
		const caption = SHARE_CAPTIONS[count % SHARE_CAPTIONS.length];
		url = `https://www.douyin.com/video/${pickedId}`;
		let r;
		try {
			r = await gw.sendDouyin({ channel_id: channelId, title: `抖音·${cfg.masterName || '主人'}` }, `${url}\n\n${caption}`, [], convId, shareScopeOf(m));
		} catch (error) {
			log('warn', `[fish-soul] 意图路由分享卡片失败：${String(error instanceof Error ? error.message : error)}`);
			r = { ok: false, error: String(error instanceof Error ? error.message : error) };
		}
		try {
			const recentRaw = ctx.kvGet('douyin.share.recent', []);
			const recent = Array.isArray(recentRaw) ? recentRaw : [];
			ctx.kvSet('douyin.share.recent', [pickedId, ...recent.filter((x) => x !== pickedId)].slice(0, 20));
			ctx.kvSet('intent.share.counter', count + 1);
		} catch { /* 记录失败不影响已发送 */ }
		if (r?.ok !== true) {
			const why = oneLine(r?.error || r?.cardFailed || '发送失败', 60);
			return { sent: false, ok: false, replyText: `视频卡片没发出去：${why}` };
		}
		if (r.cardFailed) log('warn', `[fish-soul] 意图路由分享卡片降级为文字/未确认：${String(r.cardFailed).slice(0, 120)}`);
		log('info', `[fish-soul] 意图路由 ${d.intent}/${d.branch} 已发送 ${pickedId}${title ? `《${title}》` : ''}`);
		return { sent: true, ok: true, replyText: caption, cardFailed: r.cardFailed || '' };
	}
};
