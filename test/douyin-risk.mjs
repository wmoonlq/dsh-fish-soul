/**
 * 抖音发送降险护栏（lib/douyin-risk.js）：
 *   - 文本相似度 / 配置归一
 *   - 冷却拦截、24h / 1h 限流、最小间隔等待
 *   - 内容去重命中后用 LLM 改写（失败回退原文）
 *   - 连续 unconfirmed → 自动冷却；delivered 重置连败
 *   - 接到网关 sendDouyin 上（开关由 douyin.risk.enabled 控制，默认关闭）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { tmpHome } from './_tmp.mjs';

process.env.DSH_HOME = tmpHome('douyin-risk-');
const {
	DouyinRiskGuard, douyinRiskConfig, textSimilarity, normRiskText,
	loadDouyinRiskState, saveDouyinRiskState, resetDouyinRiskState, DOUYIN_RISK_KV
} = await import('../lib/douyin-risk.js');
const { ChatGateway } = await import('../lib/gateway.js');
const { openDatabase } = await import('../lib/db.js');

const UID = '7000000000000000001';
const SELF = '1234567890123456789';
const CONV = `0:1:${UID}:${SELF}`;
const NAME = '主人抖音';

function memDb() {
	const db = new DatabaseSync(':memory:');
	db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
	return db;
}

function makeGuard({ risk = {}, db = memDb(), callLlm = null, sleep = () => undefined } = {}) {
	const guard = new DouyinRiskGuard({
		db: () => db,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, ...risk } } }),
		callLlm,
		sleep
	});
	return { guard, db };
}

test('配置归一：缺省/非法值都有兜底，enabled 只认 true；频率限制默认 0=不限', () => {
	const c = douyinRiskConfig(undefined);
	assert.equal(c.enabled, false, '默认关闭');
	assert.equal(c.maxPerDay, 0, '默认不按条数拦');
	assert.equal(c.maxPerHour, 0, '默认不按条数拦');
	assert.equal(c.minGapMs, 0);
	assert.equal(c.unconfirmedToCooldown, 0, '默认不自动冷却（不上锁）');
	const c2 = douyinRiskConfig({ enabled: true, maxPerHour: 0, similarityThreshold: 5, delayMinMs: 500, delayMaxMs: 100 });
	assert.equal(c2.enabled, true);
	assert.equal(c2.maxPerHour, 0, '0 = 不限');
	assert.equal(douyinRiskConfig({ maxPerHour: -3 }).maxPerHour, 0, '负数归一成 0（不限）');
	assert.equal(c2.similarityThreshold, 1, '相似度阈值夹到 0~1');
	assert.equal(c2.delayMaxMs, 500, 'delayMax 不能小于 delayMin');
	assert.equal(douyinRiskConfig({ enabled: 'yes' }).enabled, false, '只认布尔 true');
});

test('相似度：归一化后相同/包含算 1，不相干很低', () => {
	assert.equal(normRiskText('你好！ 在吗？'), '你好在吗');
	assert.equal(textSimilarity('这个给你看看', '这个给你看看。'), 1);
	assert.equal(textSimilarity('收藏的视频：本地还没记录', '收藏的视频：本地还没记录。'), 1);
	assert.ok(textSimilarity('今天天气不错', '帮我看看这个视频讲的是什么') < 0.3);
	assert.ok(textSimilarity('给你找了个猫咪视频，看看喜不喜欢', '给你找了个狗狗视频，看看喜不喜欢') > 0.6);
});

test('冷却中：prepare 直接拦下，不调用 sleep', async () => {
	let slept = 0;
	const db = memDb();
	saveDouyinRiskState(db, { sends: [], texts: [], cooldownUntil: Date.now() + 3_600_000, cooldownReason: '测试冷却', unconfirmedStreak: 0 });
	const guard = new DouyinRiskGuard({
		db: () => db,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0 } } }),
		sleep: async (ms) => { slept += ms; }
	});
	const r = await guard.prepare('你好');
	assert.equal(r.allow, false);
	assert.match(r.reason, /冷却中/);
	assert.equal(slept, 0);
});

test('限流：1 小时 / 24 小时上限与最小间隔等待', async () => {
	const now = Date.now();
	const db1 = memDb();
	saveDouyinRiskState(db1, { sends: [now - 1000, now - 2000], texts: [], cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 });
	const g1 = new DouyinRiskGuard({ db: () => db1, getConfig: () => ({ douyin: { risk: { enabled: true, maxPerHour: 2, maxPerDay: 50, minGapMs: 0 } } }) });
	const r1 = await g1.prepare('第一条');
	assert.equal(r1.allow, false);
	assert.match(r1.reason, /1 小时内已发 2 条/);

	const db2 = memDb();
	saveDouyinRiskState(db2, { sends: [now - 7_200_000, now - 7_300_000], texts: [], cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 });
	const g2 = new DouyinRiskGuard({ db: () => db2, getConfig: () => ({ douyin: { risk: { enabled: true, maxPerHour: 10, maxPerDay: 2, minGapMs: 0 } } }) });
	const r2 = await g2.prepare('第二条');
	assert.equal(r2.allow, false);
	assert.match(r2.reason, /24 小时内已发 2 条/);

	let slept = 0;
	const db3 = memDb();
	saveDouyinRiskState(db3, { sends: [now - 500], texts: [], cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 });
	const g3 = new DouyinRiskGuard({
		db: () => db3,
		getConfig: () => ({ douyin: { risk: { enabled: true, maxPerHour: 10, maxPerDay: 10, minGapMs: 4000 } } }),
		sleep: async (ms) => { slept += ms; }
	});
	const r3 = await g3.prepare('第三条');
	assert.equal(r3.allow, true);
	assert.ok(r3.waitedMs >= 3300 && r3.waitedMs <= 4000, `按最小间隔等约 3500ms（实际 ${r3.waitedMs}）`);
	assert.equal(slept, r3.waitedMs);
});

test('不限频模式（maxPerDay/maxPerHour/minGap 均为 0）：发很多条也不按条数拦', async () => {
	const { guard, db } = makeGuard({ risk: {} });
	for (let i = 0; i < 10; i++) guard.record(`第 ${i} 条不一样的消息内容`, { ok: true, delivered: true, parts: [{ type: 'text' }] });
	assert.ok(loadDouyinRiskState(db).sends.length >= 10, '时间戳照记，只是不拿来拦');
	const r = await guard.prepare('再来一条不一样的话');
	assert.equal(r.allow, true);
	assert.equal(r.waitedMs, 0, '默认不等最小间隔');
});

test('内容查重：太像时用 LLM 改写；改写失败保持原文放行', async () => {
	const base = { sends: [], texts: [{ t: Date.now() - 1000, text: '给你找了个猫咪视频，看看喜不喜欢' }], cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 };
	let asked = '';
	const db = memDb();
	saveDouyinRiskState(db, base);
	const g = new DouyinRiskGuard({
		db: () => db,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.7 } } }),
		callLlm: async (prompt) => { asked = prompt; return '换了个说法：这只猫挺逗，要不要瞅瞅'; }
	});
	const r = await g.prepare('给你找了个猫咪视频，看看喜不喜欢。');
	assert.equal(r.allow, true);
	assert.equal(r.rewritten, true);
	assert.equal(r.text, '换了个说法：这只猫挺逗，要不要瞅瞅');
	assert.equal(r.similarity, 1);
	assert.match(asked, /太像了/, '改写提示词要说明原因');

	const db2 = memDb();
	saveDouyinRiskState(db2, base);
	const g2 = new DouyinRiskGuard({
		db: () => db2,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.7 } } }),
		callLlm: async () => { throw new Error('llm down'); }
	});
	const r2 = await g2.prepare('给你找了个猫咪视频，看看喜不喜欢');
	assert.equal(r2.allow, true, '改写失败不能拦回复');
	assert.equal(r2.rewritten, false);
	assert.equal(r2.text, '给你找了个猫咪视频，看看喜不喜欢');

	// 不相似：不调 LLM
	let called = 0;
	const db3 = memDb();
	saveDouyinRiskState(db3, base);
	const g3 = new DouyinRiskGuard({
		db: () => db3,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.7 } } }),
		callLlm: async () => { called += 1; return 'xx'; }
	});
	const r3 = await g3.prepare('晚上早点睡');
	assert.equal(r3.rewritten, false);
	assert.equal(called, 0);
});

test('连续 unconfirmed 触发自动冷却；delivered 重置连败；reset 能清掉', async () => {
	const { guard, db } = makeGuard({ risk: { unconfirmedToCooldown: 2, cooldownHours: 1 } });
	guard.record('第一条', { ok: true, delivered: false, parts: [{ type: 'text' }] });
	assert.equal(loadDouyinRiskState(db).unconfirmedStreak, 1);
	assert.equal(loadDouyinRiskState(db).cooldownUntil, 0, '一次还没到阈值');

	guard.record('第二条', { ok: true, delivered: false, parts: [{ type: 'text' }] });
	const st = loadDouyinRiskState(db);
	assert.ok(st.cooldownUntil > Date.now(), '第二次 unconfirmed 进入冷却');
	assert.match(st.cooldownReason, /连续 2 次发送后回读不到/);

	const blocked = await guard.prepare('第三条');
	assert.equal(blocked.allow, false);
	assert.match(blocked.reason, /冷却中/);

	resetDouyinRiskState(db);
	assert.equal(loadDouyinRiskState(db).cooldownUntil, 0);
	assert.equal((await guard.prepare('第四条')).allow, true);

	// delivered 一次把连败清零
	const other = makeGuard({ risk: { unconfirmedToCooldown: 2 } });
	other.guard.record('一', { ok: true, delivered: false });
	assert.equal(loadDouyinRiskState(other.db).unconfirmedStreak, 1);
	other.guard.record('二', { ok: true, delivered: true });
	assert.equal(loadDouyinRiskState(other.db).unconfirmedStreak, 0);

	// unconfirmedToCooldown=0（默认）：被吞多少次都不自动冷却，永远放行
	const free = makeGuard({ risk: {} });
	free.guard.record('被吞一', { ok: true, delivered: false });
	free.guard.record('被吞二', { ok: true, delivered: false });
	free.guard.record('被吞三', { ok: true, delivered: false });
	assert.equal(loadDouyinRiskState(free.db).cooldownUntil, 0, '默认不上锁');
	const freePrepared = await free.guard.prepare('照样能发');
	assert.equal(freePrepared.allow, true);
});

test('内容查重（气泡级）：任一气泡太像就改写；短气泡不查重；改写重试与链接保留', async () => {
	const base = (texts) => ({ sends: [], texts, cooldownUntil: 0, cooldownReason: '', unconfirmedStreak: 0 });
	const hist = [{ t: Date.now() - 1000, text: '这个给你看看' }];

	// 整条回复里有一个气泡和历史太像 → 触发改写
	let prompts = [];
	const db1 = memDb();
	saveDouyinRiskState(db1, base(hist));
	const g1 = new DouyinRiskGuard({
		db: () => db1,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.65, minDedupeChars: 6 } } }),
		callLlm: async (p) => { prompts.push(p); return '刚刷到一个挺有意思的，发你看看'; }
	});
	const r1 = await g1.prepare('喏\n\n这个给你看看。');
	assert.equal(r1.rewritten, true);
	assert.equal(r1.text, '刚刷到一个挺有意思的，发你看看');
	assert.equal(r1.similarity, 1);

	// 短气泡「在」不参与查重（人本来就会反复说）
	let called = 0;
	const db2 = memDb();
	saveDouyinRiskState(db2, base([{ t: Date.now() - 1000, text: '在' }]));
	const g2 = new DouyinRiskGuard({
		db: () => db2,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.5, minDedupeChars: 6 } } }),
		callLlm: async () => { called += 1; return 'x'; }
	});
	const r2 = await g2.prepare('在');
	assert.equal(r2.rewritten, false);
	assert.equal(called, 0);

	// 第一次改写还是太像 → 第二次再试；第二次明显不同才接受
	let attempts = 0;
	const db3 = memDb();
	saveDouyinRiskState(db3, base(hist));
	const g3 = new DouyinRiskGuard({
		db: () => db3,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.65, minDedupeChars: 6 } } }),
		callLlm: async () => { attempts += 1; return attempts === 1 ? '这个给你看看呀。' : '换了个视频，你瞅瞅'; }
	});
	const r3 = await g3.prepare('这个给你看看');
	assert.equal(attempts, 2, '第一次改写仍太像 → 要重试');
	assert.equal(r3.rewritten, true);
	assert.equal(r3.text, '换了个视频，你瞅瞅');

	// 链接必须原样保留：改写丢了链接就不采用
	const db4 = memDb();
	const link = 'https://www.douyin.com/video/1234567890';
	saveDouyinRiskState(db4, base([{ t: Date.now() - 1000, text: `给你分享个好看的视频 ${link}` }]));
	const g4 = new DouyinRiskGuard({
		db: () => db4,
		getConfig: () => ({ douyin: { risk: { enabled: true, minGapMs: 0, similarityThreshold: 0.6, minDedupeChars: 6 } } }),
		callLlm: async () => '这个不错，你看看'
	});
	const r4 = await g4.prepare(`给你分享个好看的视频 ${link}`);
	assert.equal(r4.rewritten, false, '改写漏掉链接必须拒绝');
	assert.match(r4.text, /https:\/\/www\.douyin\.com\/video\/1234567890/);

	// record 按气泡存历史
	const { guard, db } = makeGuard({});
	guard.record('第一段话\n\n第二段话', { ok: true, delivered: true });
	const texts = loadDouyinRiskState(db).texts.map((x) => x.text);
	assert.deepEqual(texts, ['第一段话', '第二段话']);
});

test('接上网关 sendDouyin：限流拦下不发；连续被吞后冷却；默认关闭时不拦', async () => {
	const db = openDatabase();
	const clearRisk = () => { db.prepare('DELETE FROM kv WHERE key = ?').run(DOUYIN_RISK_KV); };
	clearRisk();
	const sent = [];
	const gw = new ChatGateway({
		ctx: { get: () => undefined }, db, clock: { now: () => Date.now() },
		getConfig: () => ({
			masterQqUin: '12345678',
			douyin: {
				enabled: true, shareCard: true, masterName: NAME, masterUid: `douyin:${UID}`,
				risk: { enabled: true, maxPerHour: 1, maxPerDay: 10, minGapMs: 0, unconfirmedToCooldown: 1, cooldownHours: 1 }
			}
		}),
		log: () => {}, channel: { connected: true },
		douyin: { connected: true, send: async (name, parts) => { sent.push(parts); return { ok: true, delivered: true, parts }; }, shareCard: async () => ({ ok: true, verified: true }) },
		soul: { memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});

	const r1 = await gw.sendDouyin({ channel_id: `douyin:${NAME}` }, '第一条', [], CONV);
	assert.equal(r1.ok, true);
	assert.equal(sent.length, 1);

	const r2 = await gw.sendDouyin({ channel_id: `douyin:${NAME}` }, '第二条', [], CONV);
	assert.equal(r2.ok, false, '1 小时上限 1 条：第二条被护栏拦下');
	assert.match(r2.error, /1 小时内已发 1 条/);
	assert.equal(sent.length, 1, '被拦下的不能真的调用通道');

	// 冷却：另一种配置（每小时上限放开），首次 unconfirmed 直接冷却
	clearRisk();
	const dbB = openDatabase();
	const sentB = [];
	const gwB = new ChatGateway({
		ctx: { get: () => undefined }, db: dbB, clock: { now: () => Date.now() },
		getConfig: () => ({
			masterQqUin: '12345678',
			douyin: {
				enabled: true, shareCard: true, masterName: NAME, masterUid: `douyin:${UID}`,
				risk: { enabled: true, maxPerHour: 10, maxPerDay: 30, minGapMs: 0, unconfirmedToCooldown: 1, cooldownHours: 1 }
			}
		}),
		log: () => {}, channel: { connected: true },
		douyin: { connected: true, send: async (name, parts) => { sentB.push(parts); return { ok: true, delivered: false, parts }; }, shareCard: async () => ({ ok: true, verified: true }) },
		soul: { memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});
	const rb1 = await gwB.sendDouyin({ channel_id: `douyin:${NAME}` }, '会被吞的第一条', [], CONV);
	assert.equal(rb1.ok, true);
	assert.equal(rb1.delivered, false);
	const rb2 = await gwB.sendDouyin({ channel_id: `douyin:${NAME}` }, '冷却期间不该发', [], CONV);
	assert.equal(rb2.ok, false);
	assert.match(rb2.error, /冷却中/);
	assert.equal(sentB.length, 1, '冷却期不能再调用通道');

	// 默认关闭：不拦、不记状态
	clearRisk();
	const dbC = openDatabase();
	const sentC = [];
	const gwC = new ChatGateway({
		ctx: { get: () => undefined }, db: dbC, clock: { now: () => Date.now() },
		getConfig: () => ({ masterQqUin: '12345678', douyin: { enabled: true, shareCard: true, masterName: NAME, masterUid: `douyin:${UID}` } }),
		log: () => {}, channel: { connected: true },
		douyin: { connected: true, send: async (name, parts) => { sentC.push(parts); return { ok: true, delivered: true, parts }; }, shareCard: async () => ({ ok: true, verified: true }) },
		soul: { memorizeUnanswered: () => {}, recallInfo: () => ({ memories: [], at: 0, unknown: false }) }
	});
	await gwC.sendDouyin({ channel_id: `douyin:${NAME}` }, '一', [], CONV);
	await gwC.sendDouyin({ channel_id: `douyin:${NAME}` }, '二', [], CONV);
	assert.equal(sentC.length, 2);
	assert.equal(loadRiskRaw(dbC), null, '关闭时不写 kv 状态');
});

function loadRiskRaw(db) {
	const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(DOUYIN_RISK_KV);
	return row ? JSON.parse(row.value) : null;
}
