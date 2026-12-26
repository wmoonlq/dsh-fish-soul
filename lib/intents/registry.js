/**
 * 意图槽位注册表（插电式核心）：
 * 每个槽位是一个自包含插件对象：
 * {
 *   id, label, description, branches, slots, action,
 *   specOrder, promptOrder, rulePriority,       // 排序/展示位置
 *   classifierBlock?, classifierRules?, llmHints?,
 *   helpLabel?, helpExample?,
 *   matchRules?(text) -> decision | null,         // 规则快匹配
 *   handle?(decision, ctx, m, cfg, convId) -> {sent, ok?, replyText, ...} | string
 * }
 * 注册后：分类提示词、意图清单、帮助菜单、规则路由、动作分发全部自动派生；
 * 新增业务只需新增一个槽位文件并通过 createIntentRouter({ extraSlots: [...] }) 注入，不必改核心代码。
 */
export function validateSlot(slot) {
	const errors = [];
	if (!slot || typeof slot !== 'object') return ['slot must be an object'];
	if (!/^[a-z][a-z0-9_]*$/.test(String(slot.id ?? ''))) errors.push('id must be snake_case');
	if (!slot.label) errors.push('label required');
	if (!slot.branches || typeof slot.branches !== 'object') errors.push('branches required');
	if (!slot.slots || typeof slot.slots !== 'object') errors.push('slots required');
	if (typeof slot.action !== 'string' || slot.action === '') errors.push('action required');
	if (slot.handle !== undefined && typeof slot.handle !== 'function') errors.push('handle must be function');
	if (slot.matchRules !== undefined && typeof slot.matchRules !== 'function') errors.push('matchRules must be function');
	return errors;
}

export function createSlotRegistry(initialSlots = []) {
	const map = new Map();
	const registry = {
		register(slot) {
			const errors = validateSlot(slot);
			if (errors.length > 0) throw new Error(`invalid intent slot ${slot?.id ?? '?'}: ${errors.join(', ')}`);
			map.set(slot.id, slot);
			return registry;
		},
		get(id) { return map.get(String(id ?? '')) ?? null; },
		has(id) { return map.has(String(id ?? '')); },
		ids() { return [...map.keys()]; },
		list() { return [...map.values()]; },
		sorted(field) {
			return registry.list().slice().sort((a, b) => (a[field] ?? 100) - (b[field] ?? 100));
		},
		/** 规则快路径：按 rulePriority 依次调用各槽位自己的 matchRules。 */
		matchRules(text) {
			const t = String(text ?? '').trim();
			if (t === '') return null;
			for (const slot of registry.sorted('rulePriority')) {
				if (typeof slot.matchRules !== 'function') continue;
				const hit = slot.matchRules(t);
				if (hit) return { ...hit, intent: slot.id };
			}
			return null;
		}
	};
	for (const slot of initialSlots) registry.register(slot);
	return registry;
}
