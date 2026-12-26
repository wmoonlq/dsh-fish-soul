const CLASSIFY_TIMEOUT_MS = 4000;

/** 是否值得调用轻量分类模型：由各槽位声明的 llmHints 汇总决定。 */
export function shouldTryLlm(text, registry) {
	const t = String(text ?? '');
	return registry.list().some((slot) => (slot.llmHints ?? []).some((hint) => hint !== '' && t.includes(hint)));
}

/** 校验分类模型输出：intent/branch 必须来自注册表，slots 值截断为字符串。 */
export function validDecision(data, registry) {
	if (data === null || typeof data !== 'object') return null;
	const intent = String(data.intent ?? '').trim();
	const slot = registry.get(intent);
	if (!slot) return null;
	const confidence = Number(data.confidence ?? 0);
	if (!Number.isFinite(confidence) || confidence < 0.65) return null;
	if (intent === 'chat') return { intent: 'chat', branch: 'smalltalk', slots: {}, confidence, by: 'llm' };
	const branch = String(data.branch ?? '').trim();
	const branches = Array.isArray(slot.branches) ? slot.branches : Object.keys(slot.branches ?? {});
	if (branch !== '' && !branches.includes(branch)) return null;
	const slots = data.slots !== null && typeof data.slots === 'object' && !Array.isArray(data.slots) ? data.slots : {};
	const clean = {};
	for (const [k, v] of Object.entries(slots)) {
		if (typeof v === 'string' || typeof v === 'number') clean[k] = String(v).slice(0, 80);
	}
	return { intent, branch: branch || branches[0], slots: clean, confidence, by: 'llm' };
}

export async function classifyByLlm(text, callLlm, registry, prompt) {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), CLASSIFY_TIMEOUT_MS);
	timer.unref?.();
	try {
		const fullPrompt = `${prompt}\n\n用户消息：<msg>${String(text ?? '').replace(/\s+/g, ' ').slice(0, 300)}</msg>\n只输出 JSON：`;
		const raw = await callLlm(fullPrompt, { maxTokens: 180, signal: controller.signal });
		if (typeof raw !== 'string' || raw.trim() === '') return null;
		const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
		const m = /\{[\s\S]*\}/.exec(s);
		if (m === null) return null;
		return validDecision(JSON.parse(m[0]), registry);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** 完整意图识别：槽位规则 →（若带提示线索）分类模型 → 兜底 chat。 */
export async function classifyText(text, { registry, callLlm, prompt }) {
	const rule = registry.matchRules(text);
	if (rule !== null) return rule;
	if (!shouldTryLlm(text, registry)) return { intent: 'chat', branch: 'smalltalk', slots: {}, confidence: 1, by: 'default' };
	const llm = await classifyByLlm(text, callLlm, registry, prompt);
	return llm ?? { intent: 'chat', branch: 'smalltalk', slots: {}, confidence: 0, by: 'default' };
}
