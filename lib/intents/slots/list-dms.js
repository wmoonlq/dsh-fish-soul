import { extractContact, extractLimit } from '../matchers.js';
import { briefText, channelLabel } from '../util.js';

/** 看私信 / 谁找我槽位：读本地归档/收件箱，输出自然摘要。 */
export const listDmsSlot = {
	id: 'list_dms',
	label: '看私信 / 谁找我',
	description: '查看最近私信会话、未读 / 待处理私信，或和某人的私信摘要。',
	branches: {
		recent: '最近私信 / 私信列表',
		unread: '未读 / 未回 / 谁找我 / 有没有新消息',
		by_contact: '和某个联系人的私信'
	},
	slots: {
		contact: '联系人昵称，可空',
		limit: '返回会话数，默认 5'
	},
	action: 'list_dms',
	specOrder: 2,
	promptOrder: 2,
	rulePriority: 40,
	classifierBlock: `2. list_dms
   - recent：看私信/私信列表。slots: {"limit":5}
   - unread：谁找我/未读/未回/有没有新消息。slots: {}
   - by_contact：和某人的私信。slots: {"contact":"昵称"}`,
	classifierRules: [],
	llmHints: ['私信', '谁找我', '未读', '未回'],
	helpLabel: '看私信',
	helpExample: '看看私信',
	matchRules(text) {
		const t = String(text ?? '').trim();
		if (/私信|谁找我|有人找我|未读|未回|新消息|消息列表|收件箱|消息栏/.test(t) && !/发(?:个|条|一下)?私信/.test(t)) {
			const contact = extractContact(t, '私信');
			if (contact !== '') return { intent: 'list_dms', branch: 'by_contact', slots: { contact, limit: 8 }, confidence: 0.95, by: 'rule' };
			if (/未读|未回|谁找我|有人找我|有没有.{0,4}(?:消息|私信)|新消息|待回/.test(t)) {
				return { intent: 'list_dms', branch: 'unread', slots: { limit: 5 }, confidence: 0.96, by: 'rule' };
			}
			return { intent: 'list_dms', branch: 'recent', slots: { limit: extractLimit(t, 5) }, confidence: 0.95, by: 'rule' };
		}
		return null;
	},
	async handle(d, ctx, m) {
		const branch = d.branch;
		const slots = d.slots ?? {};
		const limit = Math.min(10, Math.max(1, Number(slots.limit) || 5));
		if (branch === 'unread') {
			// 当前这条正在 processing（调用栈里就是它），不算“别人找我”的未处理私信
			const currentMid = String(m?.messageId ?? '');
			const pending = (() => {
				try {
					return currentMid !== ''
						? ctx.db.prepare("SELECT status, COUNT(*) AS n FROM douyin_inbox WHERE status IN ('pending','processing') AND NOT (channel_id = ? AND message_id = ?) GROUP BY status").all(m.channelId, currentMid)
						: ctx.db.prepare("SELECT status, COUNT(*) AS n FROM douyin_inbox WHERE status IN ('pending','processing') GROUP BY status").all();
				} catch { return []; }
			})();
			const total = pending.reduce((n, r) => n + Number(r.n || 0), 0);
			const gaps = (() => { try { return Number(ctx.db.prepare('SELECT COUNT(DISTINCT channel_id) AS n FROM douyin_inbox_gap WHERE acknowledged = 0').get()?.n ?? 0); } catch { return 0; } })();
			if (gaps > 0) ctx.log('info', `[fish-soul] 历史私信缺口 ${gaps} 个未核对（不在回复里对主人说技术细节）`);
			return { sent: false, replyText: total > 0 ? `有 ${total} 条待处理的私信，我还没来得及处理完。` : '现在没有待处理的私信。' };
		}
		if (branch === 'by_contact') {
			const contact = String(slots.contact ?? '').trim();
			if (contact === '') return { sent: false, replyText: '想查谁的私信？说个昵称。' };
			const channel = ctx.findContactChannel(contact);
			if (channel === '') return { sent: false, replyText: `没找到和「${contact}」的私信记录。` };
			const rows = ctx.recentChannels(20).find((r) => r.channel_id === channel);
			if (!rows) return { sent: false, replyText: `没找到和「${contact}」的私信记录。` };
			const who = channel === m.channelId ? '你' : (rows.who || '对方');
			return { sent: false, replyText: `和「${contact}」最近的私信：${who}：${briefText(rows.content, 60)}` };
		}
		const rows = ctx.recentChannels(limit);
		if (rows.length === 0) return { sent: false, replyText: '还没有私信记录。' };
		const listed = rows.map((r, i) => {
			const isMaster = r.channel_id === m.channelId;
			const label = isMaster ? '主人' : channelLabel(r.channel_id);
			const who = isMaster ? '你' : (r.who || '对方');
			return `${i + 1}. ${label} — ${who}：${briefText(r.content, 60)}`;
		}).join('\n');
		return { sent: false, replyText: `最近私信（共 ${rows.length} 个会话）：\n${listed}` };
	}
};
