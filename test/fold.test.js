// test/fold.mjs —— node:test 覆盖规格要求的关键行为。
// 运行：node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStore } from '../lib/store.js';
import { DEFAULTS } from '../lib/config.js';
import {
  compressSegment, planMerge, mergeBlocks, planEvict, evictBlock, pickFoldSpan, planSurfaceFold, planSurfaceForget, mentionsBlock, touchBlock, pickSummaryMerge,
} from '../lib/fold.js';

// ---------- 工具：建临时 store ----------
function tmpStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fold-test-'));
  return createStore(dir);
}
function mkBlock(id, tier, created, extra = {}) {
  return {
    id, sid: 's1', tier, summary: 'x'.repeat(tier), chars: 0,
    rawRef: 'raw/' + id + '.json', created, state: 'active',
    pinned: false, sources: [], ...extra,
  };
}

// ---------- store：后写覆盖前写 + 坏行跳过 ----------
test('store: 同 id 后写覆盖前写', () => {
  const st = tmpStore();
  st.appendBlock(mkBlock('x', 1, 1, { summary: 'v1', chars: 2 }));
  st.appendBlock(mkBlock('x', 1, 1, { summary: 'v2', chars: 2 }));
  const b = st.getBlock('x');
  assert.equal(b.summary, 'v2'); // 取到的是最后一次写入
});

test('store: 坏行被跳过，不影响解析', () => {
  const st = tmpStore();
  st.appendBlock(mkBlock('a', 1, 1, { summary: 'ok', chars: 2 }));
  fs.appendFileSync(st.blocksFile, '}{ this is a broken line\n');
  st.appendBlock(mkBlock('b', 1, 2, { summary: 'ok2', chars: 3 }));
  const list = st.listBlocks('s1');
  assert.deepEqual(list.map((x) => x.id).sort(), ['a', 'b']); // 坏行未混入
});

// ---------- store：listBlocks 去重 + 升序；setState；ledger ----------
test('store: listBlocks 按 id 去重且 created 升序', () => {
  const st = tmpStore();
  st.appendBlock(mkBlock('z', 1, 100, { summary: 'a', chars: 1 }));
  st.appendBlock(mkBlock('y', 1, 50, { summary: 'b', chars: 1 }));
  st.appendBlock(mkBlock('z', 1, 100, { summary: 'a2', chars: 2 })); // 覆盖 z
  const ids = st.listBlocks('s1').map((x) => x.id);
  assert.deepEqual(ids, ['y', 'z']); // created 50 < 100，且 z 只一条
  assert.equal(st.getBlock('z').summary, 'a2');
});

test('store: setState 打补丁仍 append-only', () => {
  const st = tmpStore();
  st.appendBlock(mkBlock('s', 1, 1, { summary: 'a', chars: 1 }));
  st.setState('s', { state: 'merged' });
  assert.equal(st.getBlock('s').state, 'merged');
});

test('store: ledger 记录事件', () => {
  const st = tmpStore();
  st.ledger({ type: 'create', id: 'm1', at: 1 });
  st.ledger({ type: 'forget', id: 'm1', at: 2 });
  const lg = st.readLedger();
  assert.equal(lg.length, 2);
  assert.equal(lg[0].type, 'create');
  assert.equal(lg[1].type, 'forget');
});

// ---------- compressSegment ----------
test('compressSegment: 产出 tier1 块头，字段齐全', async () => {
  const b = await compressSegment('s1', ['a', 'b'], (t) => 'SUM:' + t);
  assert.equal(b.sid, 's1');
  assert.equal(b.tier, 1);
  assert.equal(b.summary, 'SUM:a\nb');
  assert.equal(b.chars, b.summary.length);
  assert.equal(b.state, 'active');
  assert.equal(b.pinned, false);
  assert.deepEqual(b.sources, []);
  assert.equal(b.rawRef, 'raw/' + b.id + '.json');
});

// ---------- planMerge ----------
test('planMerge: 取队列开头连续块，达预算触发', () => {
  const cfg = { blockBudgetChars: 10, maxBlocksPerMerge: 10, keepRecentBlocks: 0, maxTier: 3 };
  const blocks = [mkBlock('b1', 1, 1, { chars: 6 }), mkBlock('b2', 1, 2, { chars: 6 }), mkBlock('b3', 1, 3, { chars: 6 })];
  assert.deepEqual(planMerge(blocks, cfg, new Set()), ['b1', 'b2']); // 6+6=12>=10
});

test('planMerge: 遇 protectedIds 立即停', () => {
  const cfg = { blockBudgetChars: 4, maxBlocksPerMerge: 10, keepRecentBlocks: 0, maxTier: 3 };
  const blocks = [mkBlock('b1', 1, 1, { chars: 6 }), mkBlock('b2', 1, 2, { chars: 6 })];
  assert.equal(planMerge(blocks, cfg, new Set(['b1'])), null); // 队首即保护
});

test('planMerge: tier >= maxTier 停止（封顶）', () => {
  const cfg = { blockBudgetChars: 8, maxBlocksPerMerge: 10, keepRecentBlocks: 0, maxTier: 2 };
  const blocks = [mkBlock('b1', 1, 1, { chars: 6 }), mkBlock('b2', 2, 2, { chars: 6 })];
  assert.equal(planMerge(blocks, cfg, new Set()), null); // b1 后遇 tier2 封顶，不足 2 块
});

test('planMerge: keepRecentBlocks 保留末尾块不参与', () => {
  const cfg = { blockBudgetChars: 8, maxBlocksPerMerge: 10, keepRecentBlocks: 2, maxTier: 3 };
  const blocks = [mkBlock('b1', 1, 1, { chars: 5 }), mkBlock('b2', 1, 2, { chars: 5 }),
    mkBlock('b3', 1, 3, { chars: 5 }), mkBlock('b4', 1, 4, { chars: 5 })];
  assert.deepEqual(planMerge(blocks, cfg, new Set()), ['b1', 'b2']); // b3,b4 为最近被冻结
});

// ---------- mergeBlocks ----------
test('mergeBlocks: sources 正确、tier+1、摘要截断', async () => {
  const cfg = { maxSummaryChars: 900, maxTier: 3 };
  const blocks = [mkBlock('b1', 1, 1, { summary: 'AAA' }), mkBlock('b2', 2, 2, { summary: 'BBB' })];
  const res = await mergeBlocks(blocks, ['b1', 'b2'], () => 'S'.repeat(1000), cfg);
  assert.equal(res.ok, true);
  assert.deepEqual(res.block.sources, ['b1', 'b2']);
  assert.equal(res.block.tier, 3); // max(1,2)+1
  assert.equal(res.block.summary.length, 900); // 截断到 maxSummaryChars
});

test('mergeBlocks: summarize 抛错 → 返回失败，旧块不动', async () => {
  const blocks = [mkBlock('b1', 1, 1, { summary: 'A' }), mkBlock('b2', 1, 2, { summary: 'B' })];
  const res = await mergeBlocks(blocks, ['b1', 'b2'], () => { throw new Error('boom'); });
  assert.equal(res.ok, false);
  assert.ok(res.error instanceof Error);
});

// ---------- evictBlock ----------
test('evictBlock: 返回 forgotten 新块头，不改 tier', () => {
  const b = mkBlock('b1', 1, 1, { summary: 'A' });
  const e = evictBlock(b);
  assert.equal(e.state, 'forgotten');
  assert.equal(e.tier, 1);
  assert.equal(b.state, 'active'); // 原块头未被改动（纯函数）
});

// ---------- planEvict ----------
test('planEvict: 只挑 tier1/active/过期/未保护，tier>=2 与未到期不动', () => {
  const cfg = { minEvictAgeMs: 1000, maxEvictPerRun: 3, keepRecentBlocks: 0 };
  const now = 5000;
  const blocks = [
    mkBlock('e1', 1, 1), mkBlock('e2', 1, 2), mkBlock('e3', 1, 3), // 够旧
    mkBlock('e4', 1, 4999),                // 未到 minEvictAge
    mkBlock('p1', 1, 1),                   // protected
    mkBlock('h1', 2, 1),                   // tier>=2
    mkBlock('f1', 1, 1, { state: 'forgotten' }), // 已遗忘
  ];
  const ids = planEvict(blocks, cfg, { protectedIds: new Set(['p1']), now });
  assert.deepEqual(ids, ['e1', 'e2', 'e3']); // 不含 e4/p1/h1/f1
});

test('planEvict: 受 maxEvictPerRun 限制', () => {
  const cfg = { minEvictAgeMs: 1000, maxEvictPerRun: 2, keepRecentBlocks: 0 };
  const now = 5000;
  const blocks = [mkBlock('a', 1, 1), mkBlock('b', 1, 2), mkBlock('c', 1, 3), mkBlock('d', 1, 4)];
  const ids = planEvict(blocks, cfg, { protectedIds: new Set(), now });
  assert.equal(ids.length, 2);
  assert.deepEqual(ids, ['a', 'b']); // 先淘汰最旧
});

test('默认参数可达：maxBlocksPerMerge × maxSummaryChars 够 blockBudgetChars', () => {
  assert.ok(DEFAULTS.maxBlocksPerMerge * DEFAULTS.maxSummaryChars >= DEFAULTS.blockBudgetChars);
});

test('listBlocks: ord 决定位置（合并块继承最旧来源位置）', () => {
  const st = tmpStore();
  st.appendBlock(mkBlock('old', 1, 100, { ord: 100, chars: 1, summary: 'a' }));
  st.appendBlock(mkBlock('new', 1, 200, { ord: 200, chars: 1, summary: 'b' }));
  st.appendBlock(mkBlock('merged', 2, 300, { ord: 100, sources: ['old'], chars: 1, summary: 'c' }));
  const ids = st.listBlocks('s1').map((x) => x.id);
  assert.ok(ids.indexOf('merged') < ids.indexOf('new')); // 按 ord 而非 created 排
});

test('mergeBlocks: 新块 ord 取来源中最旧', async () => {
  const blocks = [mkBlock('b1', 1, 1, { ord: 5 }), mkBlock('b2', 1, 2, { ord: 7 })];
  const res = await mergeBlocks(blocks, ['b1', 'b2'], () => 'S');
  assert.equal(res.ok, true);
  assert.equal(res.block.ord, 5);
});

test('planEvict: 末尾 keepRecentBlocks 冻结块不淘汰', () => {
  const cfg = { minEvictAgeMs: 1000, maxEvictPerRun: 5, keepRecentBlocks: 2 };
  const now = 5000;
  const blocks = [mkBlock('a', 1, 1), mkBlock('b', 1, 2), mkBlock('c', 1, 3), mkBlock('d', 1, 4)];
  const ids = planEvict(blocks, cfg, { protectedIds: new Set(), now });
  assert.deepEqual(ids, ['a', 'b']);
});

test('planSurfaceFold: 跳过 system 与已有折叠块，折口落在真人 user 前', () => {
  const evs = {
    1: { type: 'system/message' },
    2: { type: 'user/message', data: { role: 'user', source: { kind: 'compaction' }, content: 'old summary' } },
    3: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '任务' } },
    4: { type: 'assistant/message', data: { message: { role: 'assistant', content: 'a1' } } },
    5: { type: 'tool/result', data: { message: { role: 'tool', content: 'r1' } } },
    6: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '新任务' } },
    7: { type: 'assistant/message', data: { message: { role: 'assistant', content: 'a2' } } },
  };
  const nodes = [1,2,3,4,5,6,7,8,9];
  const span = planSurfaceFold(nodes, (s) => evs[s] || null, { keepRecentMessages: 4 });
  // first 跳到下标2（seq3 真人 user）；cut=5；seq6 也是真人 user -> end=5
  assert.deepEqual(span, { from: 2, to: 5, count: 3 });
});

test('planSurfaceFold: 正常选到一轮之前', () => {
  const evs = {
    1: { type: 'system/message' },
    2: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '任务A' } },
    3: { type: 'assistant/message', data: { message: { role: 'assistant', content: 'a1' } } },
    4: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '任务B' } },
    5: { type: 'assistant/message', data: { message: { role: 'assistant', content: 'a2' } } },
    6: { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: '任务C' } },
    7: { type: 'assistant/message', data: { message: { role: 'assistant', content: 'a3' } } },
  };
  const nodes = [1,2,3,4,5,6,7,8,9];
  const span = planSurfaceFold(nodes, (s) => evs[s] || { type: 'assistant/message', data: { message: { role: 'assistant', content: 'x' } } }, { keepRecentMessages: 5 });
  // first=1; cut=4; 往下找真人 user: 下标3(seq 4) -> end=3
  assert.deepEqual(span, { from: 1, to: 3, count: 2 });
});

test('planSurfaceFold: days 只选最近几天的旧对话', () => {
  const now = 1_700_000_000_000, day = 86400000;
  const mk = (t, role, kind) => role === 'user' ? { type:'user/message', time:t, data:{ role:'user', source:{kind}, content:'x' } } : { type:'assistant/message', time:t, data:{ message:{ role:'assistant', content:'a' } } };
  const evs = {
    1: { type:'system/message', time: now - day*10 },
    2: mk(now - day*5, 'user', 'user'), 3: mk(now - day*5, 'assistant'),
    4: mk(now - day*2, 'user', 'user'), 5: mk(now - day*2, 'assistant'),
    6: mk(now - day*1, 'user', 'user'), 7: mk(now - day*1, 'assistant'),
    8: mk(now, 'user', 'user'), 9: mk(now, 'assistant'),
  };
  const nodes = [1,2,3,4,5,6,7,8,9];
  const span = planSurfaceFold(nodes, (s)=>evs[s], { keepRecentMessages: 4 }, { days: 3, now });
  // 保护区 cut=5；end=5 落在 seq6(真人 user) 前；days=3 起点取 seq4(now-2d)，得 [3,5)
  assert.deepEqual(span, { from: 3, to: 5, count: 2 });
});

test('planSurfaceForget: 只忘过期的旧前缀，留保护窗和近期', () => {
  const now = 1_700_000_000_000, day = 86400000;
  const mk = (t, role) => role === 'user'
    ? { type: 'user/message', time: t, data: { role: 'user', source: { kind: 'user' }, content: 'x' } }
    : { type: 'assistant/message', time: t, data: { message: { role: 'assistant', content: 'a' } } };
  const evs = {
    1: { type: 'system/message', time: now - day * 10 },
    2: mk(now - day * 10, 'user'), 3: mk(now - day * 10, 'assistant'),
    4: mk(now - day * 9, 'user'), 5: mk(now - day * 9, 'assistant'),
    6: mk(now - 3600_000, 'user'), 7: mk(now - 3600_000, 'assistant'),
    8: mk(now - 1800_000, 'user'), 9: mk(now - 1800_000, 'assistant'),
  };
  const nodes = [1,2,3,4,5,6,7,8,9];
  const span = planSurfaceForget(nodes, (s) => evs[s], { keepRecentMessages: 3, forgetAfterMs: 7 * day }, { now });
  assert.deepEqual(span, { from: 1, to: 5, count: 4 });
});

test('planSurfaceForget: 全是近期就返回 null', () => {
  const now = 1_700_000_000_000;
  const mk = (t, role) => role === 'user'
    ? { type: 'user/message', time: t, data: { role: 'user', source: { kind: 'user' }, content: 'x' } }
    : { type: 'assistant/message', time: t, data: { message: { role: 'assistant', content: 'a' } } };
  const evs = {};
  for (let i = 1; i <= 9; i++) evs[i] = mk(now - 1000 * i, i % 2 ? 'user' : 'assistant');
  const nodes = [1,2,3,4,5,6,7,8,9];
  assert.equal(planSurfaceForget(nodes, (s) => evs[s], { keepRecentMessages: 3, forgetAfterMs: 7 * 86400000 }, { now }), null);
});

test('touchBlock: 每次加六小时，每天累计封顶二十四小时，跨天清零', () => {
  const h = 3600000;
  const now = new Date(2026, 11, 21, 10).getTime();
  const b = { id: 'b1', expiresAt: now };
  const cfg = { mentionExtendMs: 6 * h, mentionDailyCapMs: 24 * h };
  let t = touchBlock(b, now, cfg);
  assert.equal(t.expiresAt, now + 6 * h);
  for (let i = 2; i <= 4; i++) t = touchBlock(t, now + i * 1000, cfg);
  assert.equal(t.expiresAt, now + 24 * h);
  assert.equal(touchBlock(t, now + 5000, cfg), null);
  const t2 = touchBlock(t, now + 24 * h, cfg);
  assert.equal(t2.expiresAt, t.expiresAt + 6 * h);
});

test('pickSummaryMerge: 池超线且旧摘要快到期才挑最旧的', () => {
  const now = 1_700_000_000_000;
  const mk = (id, chars, exp) => ({ id, sid: 's', state: 'active', tier: 1, pinned: false, summary: 'x'.repeat(chars), chars, ord: now + Number(id.slice(1)), created: now, expiresAt: exp });
  const cfg = { summaryPoolChars: 100, keepRecentBlocks: 0, maxBlocksPerMerge: 2, mergeSoonMs: 3600000 };
  const far = now + 10 * 3600000;
  assert.equal(pickSummaryMerge([mk('a1', 30, far), mk('a2', 30, far)], cfg, now), null);
  assert.equal(pickSummaryMerge([mk('a1', 60, far), mk('a2', 60, far)], cfg, now), null);
  assert.equal(pickSummaryMerge([mk('a1', 10, now + 1000), mk('a2', 10, far)], cfg, now), null);
  assert.deepEqual(pickSummaryMerge([mk('a1', 60, now + 1000), mk('a2', 60, far)], cfg, now), ['a1', 'a2']);
});

test('mentionsBlock: 字词重合才算提起', () => {
  const block = { summary: '讨论场景卡的构建与使用机制' };
  assert.equal(mentionsBlock(block, '场景卡的构建怎么做'), true);
  assert.equal(mentionsBlock(block, '今天吃什么好'), false);
});

test('planSurfaceForget: 未到期的摘要块挡住后面的遗忘', () => {
  const now = 1_700_000_000_000, day = 86400000;
  const mk = (t, role) => role === 'user'
    ? { type: 'user/message', time: t, data: { role: 'user', source: { kind: 'user' }, content: 'x' } }
    : { type: 'assistant/message', time: t, data: { message: { role: 'assistant', content: 'a' } } };
  const evs = {
    1: { type: 'system/message', time: now - day * 10 },
    2: mk(now - day * 10, 'user'), 3: mk(now - day * 10, 'assistant'),
    4: { type: 'user/message', time: now - day * 5, data: { role: 'user', source: { kind: 'compaction', compactionId: 'b1' }, content: 'summary' } },
    5: mk(now - 3600_000, 'user'), 6: mk(now - 3600_000, 'assistant'),
    7: mk(now - 1800_000, 'user'), 8: mk(now - 1800_000, 'assistant'), 9: mk(now, 'assistant'),
  };
  const nodes = [1,2,3,4,5,6,7,8,9];
  const span = planSurfaceForget(nodes, (s) => evs[s], { keepRecentMessages: 3, forgetAfterMs: 2 * day, summaryTtlMs: day }, { now, blockOf: () => ({ id: 'b1', state: 'active', expiresAt: now + day }) });
  assert.deepEqual(span, { from: 1, to: 3, count: 2 });
});

test('pickFoldSpan: 消息太少返回 null', () => {
  const msgs = [ { role: 'user', content: 'a' }, { role: 'assistant', content: 'b' } ];
  assert.equal(pickFoldSpan(msgs, { keepRecentMessages: 8 }), null);
});

test('pickFoldSpan: 首条 user 前面有 system 也不折', () => {
  const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: '任务' }];
  for (let i = 0; i < 11; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'y' + i });
  const span = pickFoldSpan(msgs, { keepRecentMessages: 8 });
  assert.equal(span.from, 2);
  assert.equal(span.to, 5);
});

test('pickFoldSpan: 首条 user 留在外面、末尾保护窗不动', () => {
  const msgs = [{ role: 'user', content: '任务' }];
  for (let i = 0; i < 11; i++) msgs.push({ role: i % 2 ? 'assistant' : 'user', content: 'x' + i });
  const span = pickFoldSpan(msgs, { keepRecentMessages: 8 });
  assert.deepEqual(span, { from: 1, to: 4 });
});
