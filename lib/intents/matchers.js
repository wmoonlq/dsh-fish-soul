/** 文本匹配与槽位抽取的纯函数/正则；供规则路由、查询改写和槽位插件共用。 */

export const SHARE_CMD_RE = /^(?:请|麻烦)?\s*(?:能不能|能|可以)?\s*(?:你)?\s*(?:再)?\s*(?:给我|帮我|替我)?\s*(?:再|随便|随意|快|赶紧|先)?\s*(?:分享|推荐|找|搜|发|来|整|换|想看|要看|我要看|我想看)(?:一下|一个|个|点|些|几条|一条|条|一点|几个)?\s*/u;
export const MORE_RE = /^(?:再来一个|再来点|换一个|换一批|下一个视频|再分享一个|再发一个|再找个|再搜个|再来一个视频|再换一个|还有吗|还有没有)[吧呗呀啊。.!！~～?？\s]*$/u;
export const SWITCH_TOPIC_RE = /^(?:换成|换个|换一个|换到)\s*([^\s，,。.!！?？]{1,12}?)\s*的?$/u;
export const URL_ID_RE = /(?:https?:\/\/)?(?:www\.)?(?:douyin\.com|iesdouyin\.com)\/(?:video|note)\/(\d{8,20})/i;
export const SHORT_URL_RE = /(?:https?:\/\/)?v\.douyin\.com\/([A-Za-z0-9_-]+)/i;
export const REWRITE_CUE_RE = /第[一二三四五六七八九十两\d]+个|那个|那些|它(?:们)?|刚才|刚刚|上一条|前面(?:那个|说的|提的)?|之前(?:那个|说的|提的)?|照旧|同样|再来一个|换一个|再发(?:一遍|一次|一下)?|重新发|改到|改成|改为|换成|换到|调到|推到|延到|删掉|取消|然后呢|接着呢|还有呢|继续/u;
export const REWRITE_SKIP_RE = /对话栏|聊天记录|聊了(?:什么|啥)|刚才聊|说了(?:什么|啥)|有哪些消息|你(?:能|会)(?:干|做)(?:嘛|什么|啥)|有哪些功能|帮助|菜单/u;

export function cleanShareKeywordPart(rest) {
	let s = String(rest ?? '').trim();
	s = s.replace(/[，,。.!！?？~～、\s]+$/u, '');
	s = s.replace(/(?:给我看(?:看)?|发给我(?:看)?|分享给我(?:看)?|让我看(?:看)?).*$/u, '');
	s = s.replace(/(?:好不好|行不行|可以吗|行吗|好吗|呗|吧|呀|啊|哈|嘛|谢谢|吗)+$/u, '');
	s = s.replace(/(?:的)?(?:抖音)?视频(?:相关|之类|方面)?.*$/u, '');
	s = s.replace(/(?:相关|类似|类的|一类|之类的|这类的)$/u, '');
	s = s.replace(/(?:的)+$/u, '');
	s = s.replace(/^(?:关于|有关|和|跟|与)\s*/u, '');
	s = s.replace(/^(?:一个|个|点|些|几条|一条|条|一点|一下)\s*/u, '');
	s = s.replace(/\s+/g, ' ').trim();
	if (/^(?:随便|随意|什么都行|什么都可|啥都行|啥都可以|任意|随机|热门|什么|啥)?$/u.test(s)) return '';
	return s.slice(0, 30);
}

const ORDINAL_REF_RE = /^(?:第[一二三四五六七八九十两\d]+个|那个|这个|它|刚才那个)$/u;

/** 清理“分享 X 的视频”里的主题词；序数词残留时优先取后置具体主题。 */
export function extractShareKeyword(rest) {
	const whole = cleanShareKeywordPart(rest);
	if (!ORDINAL_REF_RE.test(whole)) return whole;
	const clauses = String(rest ?? '').split(/[，,；;。.!?！？]/u).map((x) => x.trim()).filter(Boolean);
	for (const clause of clauses.reverse()) {
		if (!/视频/.test(clause)) continue;
		const alt = cleanShareKeywordPart(clause);
		if (alt !== '' && !ORDINAL_REF_RE.test(alt)) return alt;
	}
	return whole;
}

export function extractContact(text, nouns) {
	const t = String(text ?? '');
	const noun = nouns || '私信|聊天记录|聊天|对话|消息';
	const patterns = [
		new RegExp(`(?:和|跟|与)\\s*([^\\s，,。.!！?？]{1,20}?)\\s*的?\\s*(?:${noun})`, 'u'),
		new RegExp(`(?:看看?|查查?)(?:一下)?\\s*([^\\s，,。.!！?？]{1,20}?)\\s*的\\s*(?:${noun})`, 'u'),
		new RegExp(`^\\s*([^\\s，,。.!！?？]{1,20}?)\\s*的\\s*(?:${noun})`, 'u')
	];
	for (const re of patterns) {
		const m = re.exec(t);
		if (m === null) continue;
		let contact = String(m[1] ?? '').trim();
		contact = contact.replace(/^(?:帮我|给我|一下|下|这个|那个)\s*/u, '').trim();
		if (contact === '' || /^(?:我|你|他|她|它|我们|你们|他们|大家|一下|下|这个|那个|这些|那些|所有|最近|新|未读|未回|私信|消息|对话|聊天|对话栏|当前|自己)$/u.test(contact)) continue;
		if (/^(?:看|查|私信|消息|对话|聊天)/u.test(contact)) continue;
		return contact.slice(0, 20);
	}
	return '';
}

export function extractMessageKeyword(text) {
	const t = String(text ?? '');
	const quoted = /[“"'「『]([^”"'」』]{1,20})[”"'」』]/u.exec(t);
	if (quoted !== null) return quoted[1].trim();
	const m = /(?:搜索?|查找?|找|提到|聊到|说到|说过)\s*(?:一下)?\s*(?:关于)?\s*([^\s，,。.!！?？]{1,20})/u.exec(t);
	if (m === null) return '';
	let kw = String(m[1] ?? '').replace(/(?:的)?(?:聊天记录|对话记录|消息记录|记录|消息|内容|对话)$/u, '').trim();
	if (/^(?:一下|下|聊天记录|消息|对话|记录|内容)$/u.test(kw)) kw = '';
	return kw.slice(0, 20);
}

export function extractLimit(text, fallback) {
	const m = /(?:最近|前|最后)?\s*(\d{1,2})\s*(?:条|个|句|位)/u.exec(String(text ?? ''));
	if (m === null) return fallback;
	const n = Number(m[1]);
	return Number.isFinite(n) && n >= 1 ? Math.min(12, Math.max(1, n)) : fallback;
}
