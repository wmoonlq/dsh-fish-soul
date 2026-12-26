/** 通用展示/标识工具（无业务依赖）。 */

export function oneLine(text, max = 36) {
	return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function briefText(text, max = 60) {
	const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
	const chars = [...flat];
	if (chars.length <= max) return flat;
	return `（长消息，共 ${chars.length} 字）`;
}

export function channelLabel(channelId) {
	const s = String(channelId ?? '');
	if (s.startsWith('douyin-group:')) return `抖音群 ${s.slice(13)}`;
	if (s.startsWith('douyin:')) return s.slice(7) || '抖音私信';
	if (s.startsWith('bili:')) return `B站 ${s.slice(5)}`;
	if (s.startsWith('qq:')) return `QQ ${s.slice(3)}`;
	return s;
}

export function conversationIdOk(convId) {
	return /^0:1:\d+:\d+$/.test(String(convId ?? '').trim());
}

/** 每次入站消息一个独立的卡片交付作用域，避免重复发同一视频时被旧账本吞掉。 */
export function shareScopeOf(m) {
	const id = String(m?.messageId ?? '').trim();
	return `intent-share-${id !== '' ? id : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}`;
}
