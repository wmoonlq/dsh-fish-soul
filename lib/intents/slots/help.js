import { buildHelpText } from '../prompts.js';

/** 功能菜单槽位：文案由注册表自动生成，新增槽位无需改这里。 */
export const helpSlot = {
	id: 'help',
	label: '功能菜单',
	description: '主人问能做什么 / 有哪些功能 / 菜单 / 帮助。',
	branches: ['menu'],
	slots: {},
	action: 'help',
	specOrder: 5,
	promptOrder: 5,
	rulePriority: 10,
	classifierBlock: '5. help：问有哪些功能/怎么用。slots: {}',
	classifierRules: [],
	llmHints: ['功能', '帮助'],
	helpLabel: null,
	helpExample: null,
	matchRules(text) {
		const t = String(text ?? '').trim();
		if (/(?:你|您)?(?:都|还|平时)?(?:能|会)(?:干|做|些|点)?(?:嘛|什么|啥)(?:功能)?|有哪些功能|有什么功能|功能列表|帮助|菜单|怎么用/.test(t)) {
			return { intent: 'help', branch: 'menu', slots: {}, confidence: 0.99, by: 'rule' };
		}
		return null;
	},
	async handle(decision, ctx) {
		return { sent: false, replyText: buildHelpText(ctx.registry) };
	}
};
