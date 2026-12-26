import { oneLine } from '../util.js';

/** 收藏槽位：查看本地记录收藏视频与表情包。 */
export const favoritesSlot = {
	id: 'favorites',
	label: '看收藏',
	description: '查看本地记录下来的收藏视频 / 收藏表情包。',
	branches: {
		all: '所有收藏概览',
		video: '收藏的视频',
		sticker: '收藏的表情包'
	},
	slots: {
		kind: 'all | video | sticker'
	},
	action: 'favorites',
	specOrder: 4,
	promptOrder: 4,
	rulePriority: 50,
	classifierBlock: `4. favorites
   - all/video/sticker：看收藏/收藏的视频/收藏的表情包。slots: {"kind":"all|video|sticker"}`,
	classifierRules: [],
	llmHints: ['收藏'],
	helpLabel: '看收藏',
	helpExample: '看看收藏',
	matchRules(text) {
		const t = String(text ?? '').trim();
		if (!/收藏/.test(t)) return null;
		if (!/(?:看|查|有哪些|什么|哪些|列表|多少|收藏夹|我的收藏|收藏了)/.test(t)) return null;
		if (/^(?:帮我|给我)?收藏\s*(?:一下)?\s*(?:这个|这条|那条|这视频|视频|这个视频)/u.test(t)) return null;
		const kind = /表情/.test(t) ? 'sticker' : (/视频/.test(t) ? 'video' : 'all');
		const branch = kind === 'sticker' ? 'sticker' : (kind === 'video' ? 'video' : 'all');
		return { intent: 'favorites', branch, slots: { kind }, confidence: 0.96, by: 'rule' };
	},
	async handle(d, ctx) {
		const slots = d.slots ?? {};
		const rawKind = String(slots.kind ?? (d.branch === 'sticker' ? 'sticker' : (d.branch === 'video' ? 'video' : 'all'))).trim();
		const kind = rawKind === 'video' || rawKind === 'sticker' ? rawKind : 'all';
		let videos = [];
		if (kind === 'all' || kind === 'video') {
			try {
				const cols = new Set(ctx.db.prepare('PRAGMA table_info(douyin_seen)').all().map((r) => String(r.name)));
				if (cols.has('collected')) videos = ctx.db.prepare('SELECT aweme_id, title, author FROM douyin_seen WHERE collected = 1 ORDER BY seen_at DESC LIMIT 5').all();
			} catch { videos = []; }
		}
		let stickers = [];
		if (kind === 'all' || kind === 'sticker') {
			try { stickers = Array.isArray(ctx.getStickers()) ? ctx.getStickers() : []; } catch { stickers = []; }
		}
		if (kind === 'all' && videos.length === 0 && stickers.length === 0) return { sent: false, replyText: '收藏夹目前是空的，视频和表情包都没有。' };
		const lines = [];
		if (kind === 'all' || kind === 'video') {
			if (videos.length > 0) {
				lines.push(`收藏的视频 ${videos.length} 条：`);
				lines.push(...videos.map((v, i) => `${i + 1}. ${oneLine(v.title || '无标题', 28)}${v.author ? `（${oneLine(v.author, 14)}）` : ''}`));
			} else {
				lines.push('收藏的视频目前是空的。');
			}
		}
		if (kind === 'all' || kind === 'sticker') {
			if (stickers.length > 0) {
				const names = stickers.slice(0, 5).map((x) => oneLine(x.summary || x.file || '', 18)).filter(Boolean).join('、');
				lines.push(`收藏的表情包 ${stickers.length} 个${names ? `：${names}` : ''}`);
			} else {
				lines.push('还没有收藏的表情包。');
			}
		}
		return { sent: false, replyText: lines.join('\n') };
	}
};
