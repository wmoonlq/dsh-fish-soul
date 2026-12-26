import { getKv, setKv } from '../db.js';
import { oneLine, briefText, channelLabel } from './util.js';

/**
 * 槽位运行上下文：集中封装数据访问/发送/归档能力。
 * 槽位插件只依赖 ctx 契约，不直接 import gateway/db/archive 等具体实现。
 */
export function createContext({ db, getGateway, getArchiveDb, getStickers, archiveLine, callLlm, personaName = () => '鱼', log = () => {} }, registry) {
	const botName = () => {
		try { return String(personaName() || '鱼'); } catch { return '鱼'; }
	};
	const archive = (channelId, who, self, text) => {
		try { archiveLine?.(channelId, { who, self, text: String(text ?? '') }); } catch { /* 归档失败不影响回复 */ }
	};
	const convOf = async () => {
		const gw = getGateway();
		if (gw === null || gw === undefined) return '';
		try { return String(await gw.masterDouyinConvId() ?? '').trim(); } catch { return ''; }
	};
	const sendText = async (channelId, cfg, convId, text) => {
		const gw = getGateway();
		const row = { channel_id: channelId, title: `抖音·${cfg.masterName || '主人'}` };
		try {
			return await gw.sendDouyin(row, String(text ?? ''), [], convId, 'intent-direct');
		} catch (error) {
			log('warn', `[fish-soul] 意图路由发文字失败：${String(error instanceof Error ? error.message : error)}`);
			return { ok: false, delivered: false, error: String(error instanceof Error ? error.message : error) };
		}
	};
	const kvGet = (key, fallback) => {
		try { return getKv(db, key, fallback); } catch { return fallback; }
	};
	const kvSet = (key, value) => {
		try { setKv(db, key, value); } catch { /* 记录失败不影响主流程 */ }
	};
	const archiveDb = () => {
		try { return getArchiveDb?.() ?? null; } catch { return null; }
	};
	const recentChannels = (limit = 5) => {
		const adb = archiveDb();
		if (!adb) return [];
		try {
			const channels = adb.prepare("SELECT DISTINCT channel_id FROM chat_text WHERE channel_id LIKE 'douyin:%' AND channel_id NOT LIKE 'douyin-group:%'").all();
			const rows = [];
			for (const ch of channels) {
				const channelId = String(ch.channel_id ?? '');
				// 优先展示对方发来的最新一句（机器人上一轮长列表回复不作为私信摘要）
				const row = adb.prepare('SELECT channel_id, who, self, content, at FROM chat_text WHERE channel_id = ? AND self = 0 ORDER BY id DESC LIMIT 1').get(channelId)
					|| adb.prepare('SELECT channel_id, who, self, content, at FROM chat_text WHERE channel_id = ? ORDER BY id DESC LIMIT 1').get(channelId);
				if (row) rows.push(row);
			}
			return rows.sort((a, b) => Number(b.at || 0) - Number(a.at || 0)).slice(0, limit);
		} catch { return []; }
	};
	const channelMessages = (channelId, limit = 6, keyword = '') => {
		const adb = archiveDb();
		if (!adb) return [];
		try {
			if (keyword !== '') {
				const rows = adb.prepare('SELECT who, self, content, at FROM chat_text WHERE channel_id = ? AND content LIKE ? ORDER BY id DESC LIMIT ?')
					.all(channelId, `%${keyword}%`, limit);
				return rows.reverse();
			}
			const rows = adb.prepare('SELECT who, self, content, at FROM chat_text WHERE channel_id = ? ORDER BY id DESC LIMIT ?')
				.all(channelId, limit);
			return rows.reverse();
		} catch { return []; }
	};
	const findContactChannel = (contact) => {
		const adb = archiveDb();
		if (!adb) return '';
		try {
			const rows = adb.prepare("SELECT DISTINCT channel_id FROM chat_text WHERE channel_id LIKE 'douyin:%'").all();
			const hit = rows.map((r) => String(r.channel_id)).find((id) => channelLabel(id).toLowerCase().includes(String(contact).toLowerCase()));
			return hit || '';
		} catch { return ''; }
	};
	const formatMessages = (rows, { masterUser = false } = {}) => rows.map((r) => {
		const self = r.self === 1 || r.self === true;
		const who = self ? botName() : (masterUser ? '主人' : (String(r.who ?? '').trim() || '对方'));
		const flat = String(r.content ?? '').replace(/\s+/g, ' ').trim();
		const len = [...flat].length;
		return `- ${who}：${len > 100 ? `（长消息，共 ${len} 字）` : flat}`;
	}).join('\n');
	const shareState = () => {
		let lastKeyword = '';
		let lastVideoId = '';
		lastKeyword = String(kvGet('intent.share.lastKeyword', '') || '');
		const raw = kvGet('douyin.share.recent', []);
		let arr = Array.isArray(raw) ? raw : [];
		if (typeof raw === 'string') { try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) arr = parsed; } catch { arr = []; } }
		lastVideoId = String(Array.isArray(arr) ? arr[0] ?? '' : '');
		return {
			lastKeyword,
			lastVideoId,
			lastVideoUrl: /^\d{8,20}$/.test(lastVideoId) ? `https://www.douyin.com/video/${lastVideoId}` : ''
		};
	};
	const recentHistoryText = (channelId, limit = 6) => {
		const adb = archiveDb();
		if (!adb) return '';
		try {
			const rows = adb.prepare('SELECT who, self, content, at FROM chat_text WHERE channel_id = ? ORDER BY id DESC LIMIT ?').all(channelId, limit).reverse();
			return rows.map((r) => `${r.self === 1 || r.self === true ? '助手' : (String(r.who ?? '').trim() || '用户')}：${oneLine(r.content, 160)}`).join('\n');
		} catch { return ''; }
	};
	return {
		db, log, getGateway, getArchiveDb, getStickers, callLlm, registry,
		botName, archive, convOf, sendText, kvGet, kvSet,
		archiveDb, recentChannels, channelMessages, findContactChannel, formatMessages, shareState, recentHistoryText,
		briefText, oneLine, channelLabel
	};
}
