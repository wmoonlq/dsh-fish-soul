/** 普通聊天是默认兜底槽位：不做规则匹配/动作，route 返回 handled:false 交给原聊天模型。 */
export const chatSlot = {
	id: 'chat',
	label: '普通聊天',
	description: '闲聊、回答问题、接上文、情绪陪伴；不执行固定动作，交给原来的聊天模型。',
	branches: ['smalltalk', 'question', 'continue'],
	slots: {},
	action: 'agent_chat',
	specOrder: 0,
	promptOrder: 6,
	rulePriority: Number.POSITIVE_INFINITY,
	classifierBlock: '6. chat：普通聊天、提问、接上文、聊到视频但并没有要求分享。slots: {}',
	classifierRules: [],
	llmHints: [],
	helpLabel: '陪你聊天',
	helpExample: null
};
