import { extractContact, extractMessageKeyword, extractLimit } from '../matchers.js';

/** 对话栏消息槽位：查看当前/指定联系人最近消息或按关键词找记录。 */
export const conversationMessagesSlot = {
	id: 'conversation_messages',
	label: '看对话栏消息',
	description: '查看当前（或指定联系人）对话里的最近消息、聊天记录，或按关键词找聊天记录。',
	branches: {
		recent: '最近几条消息 / 刚才聊了什么 / 对话栏有哪些消息',
		search: '按关键词搜聊天记录',
		by_contact: '和某个联系人的聊天记录'
	},
	slots: {
		contact: '联系人昵称，可空',
		keyword: '搜索关键词，可空',
		limit: '返回消息数，默认 6'
	},
	action: 'conversation_messages',
	specOrder: 3,
	promptOrder: 3,
	rulePriority: 30,
	classifierBlock: `3. conversation_messages
   - recent：看对话栏有哪些消息/刚才聊了什么/聊天记录。slots: {"limit":6}
   - search：按关键词找聊天记录。slots: {"keyword":"关键词"}
   - by_contact：和某人的聊天记录。slots: {"contact":"昵称"}`,
	classifierRules: [],
	llmHints: ['对话栏', '聊天记录', '对话里'],
	helpLabel: '翻对话栏消息',
	helpExample: '看一下对话栏有哪些消息',
	matchRules(text) {
		const t = String(text ?? '').trim();
		const talkNouns = /对话栏|聊天记录|对话记录|消息记录|刚才聊|刚聊|聊了(?:什么|啥)|说了(?:什么|啥)|上面的?消息|前面的?消息|这个对话|当前对话|对话里/;
		if (!talkNouns.test(t)) return null;
		const contact = extractContact(t, '聊天记录|对话记录|聊天|对话|消息|聊了|聊过|说了');
		if (contact !== '') return { intent: 'conversation_messages', branch: 'by_contact', slots: { contact, limit: 8 }, confidence: 0.95, by: 'rule' };
		if (/(?:搜索?|查找?|找|提到|说过|聊到)/.test(t)) {
			const keyword = extractMessageKeyword(t);
			if (keyword !== '') return { intent: 'conversation_messages', branch: 'search', slots: { keyword, limit: 8 }, confidence: 0.92, by: 'rule' };
		}
		return { intent: 'conversation_messages', branch: 'recent', slots: { limit: extractLimit(t, 6) }, confidence: 0.96, by: 'rule' };
	},
	async handle(d, ctx, m) {
		const branch = d.branch;
		const slots = d.slots ?? {};
		const limit = Math.min(12, Math.max(1, Number(slots.limit) || 6));
		let channel = m.channelId;
		let contact = '';
		if (branch === 'by_contact' || String(slots.contact ?? '').trim() !== '') {
			contact = String(slots.contact ?? '').trim();
			if (contact === '') return { sent: false, replyText: '想查和谁的聊天记录？说个昵称。' };
			channel = ctx.findContactChannel(contact);
			if (channel === '') return { sent: false, replyText: `没找到和「${contact}」的聊天记录。` };
		}
		const keyword = branch === 'search' || String(slots.keyword ?? '').trim() !== '' ? String(slots.keyword ?? '').trim() : '';
		if (branch === 'search' && keyword === '') return { sent: false, replyText: '想找哪段聊天？说个关键词。' };
		const fetchLimit = Math.min(36, Math.max(limit * 4, 12));
		const allRows = ctx.channelMessages(channel, fetchLimit, keyword);
		// 长回复（上一轮列表/菜单/状态）不进对话栏预览，避免把旧列表嵌套进新回复；保留用户消息和短回复
		const isLongAssistant = (r) => {
			const self = r.self === 1 || r.self === true;
			if (!self) return false;
			const raw = String(r.content ?? '');
			return /\n/.test(raw) || [...raw.replace(/\s+/g, ' ').trim()].length > 60;
		};
		const visibleAll = allRows.filter((r) => !isLongAssistant(r));
		const folded = allRows.length - visibleAll.length;
		const rows = visibleAll.slice(-limit);
		if (rows.length === 0) {
			if (folded > 0) return { sent: false, replyText: `最近只有 ${folded} 条长回复，没有更多短消息可展示。` };
			return { sent: false, replyText: keyword !== '' ? `聊天记录里没找到「${keyword}」。` : '这个对话里还没有聊天记录。' };
		}
		const head = keyword !== ''
			? `聊天记录里提到「${keyword}」的最近 ${rows.length} 条${folded > 0 ? `（另有 ${folded} 条长回复已折叠）` : ''}：`
			: `${contact !== '' ? `和「${contact}」的` : '这个对话里'}最近 ${rows.length} 条消息${folded > 0 ? `（另有 ${folded} 条长回复已折叠）` : ''}：`;
		return { sent: false, replyText: `${head}\n${ctx.formatMessages(rows, { masterUser: channel === m.channelId })}` };
	}
};
