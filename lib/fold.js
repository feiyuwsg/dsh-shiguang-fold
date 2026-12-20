// fold.mjs —— 折叠/合并/淘汰的纯函数层（不碰磁盘，不调用 store）
// 只用 node: 内置；导出具名函数；summarize 支持同步或异步（内部用 Promise.resolve 归一）。
// 设计要点：块是值对象；合并/淘汰只"产新块头"或"给计划"，写盘由调用方用 store 完成，保证可逆与影子对比。

import { randomUUID } from 'node:crypto';
import { DEFAULTS } from './config.js';

// 把消息数组拼成一段纯文本喂给 summarize。
function toText(messages) {
  return messages
    .map((m) => {
      if (typeof m === 'string') return m;
      if (m && typeof m.content === 'string') return m.content;
      return JSON.stringify(m);
    })
    .join('\n');
}

// 统一处理同步/异步 summarize：返回值一律 await。
async function runSummarize(summarize, text) {
  return await Promise.resolve(summarize(text));
}

// compressSegment：把一段消息交给 summarize(text) 得到摘要，产出一个 tier1 块头。
// 返回块头字段：id、sid、tier、summary、chars、rawRef、created、state、pinned、sources。
export async function compressSegment(sid, messages, summarize, cfg = DEFAULTS) {
  const c = { ...DEFAULTS, ...cfg };
  const text = toText(messages);
  const summary = String(await runSummarize(summarize, text)); // summarize 抛错则直接冒泡（不吞）
  const id = randomUUID();
  const now = Date.now();
  return {
    id,
    sid,
    tier: 1,
    summary,
    chars: summary.length,
    rawRef: 'raw/' + id + '.json', // 与 store.saveRaw(id, ...) 对齐
    created: now,
    ord: now,
    state: 'active',
    pinned: false,
    sources: [],
    expiresAt: now + (c.summaryTtlMs || 0),
  };
}

// planMerge：从最旧的可见块起，向后取"连续"块，摘要字数累计到 blockBudgetChars 才触发。
// 规则：块数不超 maxBlocksPerMerge；遇到 protectedIds 或 tier >= maxTier 立即停（保持连续性）。
// 返回要合并的 ids 数组；凑不齐（不足 2 块或未达预算）返回 null。
export function planMerge(blocks, cfg = DEFAULTS, protectedIds = new Set()) {
  const c = { ...DEFAULTS, ...cfg };
  const prot = protectedIds instanceof Set ? protectedIds : new Set(protectedIds || []);

  // 仅未遗忘块，按 created 升序（最旧在前）
  const visible = blocks
    .filter((b) => b.state !== 'forgotten')
    .slice()
    .sort((a, b) => (a.ord ?? a.created ?? 0) - (b.ord ?? b.created ?? 0));

  // 末尾 keepRecentBlocks 个冻结（不参与合并），从头部往后排队
  const pool = visible.slice(0, Math.max(0, visible.length - c.keepRecentBlocks));

  const ids = [];
  let acc = 0;
  for (const b of pool) {
    if (prot.has(b.id) || b.tier >= c.maxTier) break; // 命中保护/封顶即停
    ids.push(b.id);
    acc += (b.chars ?? (b.summary ? b.summary.length : 0));
    if (acc >= c.blockBudgetChars) break;             // 达到字数预算，触发
    if (ids.length >= c.maxBlocksPerMerge) break;      // 块数封顶
  }

  if (ids.length < 2 || acc < c.blockBudgetChars) return null;
  return ids;
}

// mergeBlocks：拼各块摘要调 summarize，产出新块。
// 新块 tier = max(所选 tier) + 1；sources = 被合并的 ids；摘要超 maxSummaryChars 截断。
// summarize 抛错 → 返回 {ok:false, error}，旧块不动（调用方据此不写盘）。
export async function mergeBlocks(blocks, ids, summarize, cfg = DEFAULTS) {
  const c = { ...DEFAULTS, ...cfg };
  const idset = new Set(ids);
  const picked = blocks
    .filter((b) => idset.has(b.id))
    .sort((a, b) => (a.created ?? 0) - (b.created ?? 0));

  if (picked.length < 2) throw new Error('mergeBlocks: need at least 2 blocks');

  const text = picked.map((b) => b.summary).join('\n');
  let summary;
  try {
    summary = String(await runSummarize(summarize, text));
  } catch (err) {
    return { ok: false, error: err }; // 旧块不动，由调用方决定后续
  }
  if (summary.length > c.maxSummaryChars) summary = summary.slice(0, c.maxSummaryChars);

  const maxTier = Math.max(...picked.map((b) => b.tier));
  const sid = picked[0].sid;
  const ord = Math.min(...picked.map((b) => b.ord ?? b.created ?? 0));
  const block = {
    id: randomUUID(),
    sid,
    tier: maxTier + 1,
    summary,
    chars: summary.length,
    rawRef: null, // 合并块不新存原文：原文在各来源块 rawRef 与 sources 里
    created: Date.now(),
    ord,
    state: 'active',
    pinned: false,
    sources: ids.slice(), // 记录被合并来源，可逆/审计
  };
  return { ok: true, block };
}

// pickSummaryMerge：摘要池的两个触发（2026-12-21 主人定）——活跃摘要合计字数超过 summaryPoolChars，
// 且候选旧摘要里有剩余寿命不足 mergeSoonMs 的。两条同时满足才返回最旧的一批（至少两张、最多 maxBlocksPerMerge）的 id；否则 null。
export function pickSummaryMerge(blocks, cfg = DEFAULTS, now = Date.now()) {
  const c = { ...DEFAULTS, ...cfg };
  const active = (blocks || []).filter((b) => b && b.state !== 'forgotten');
  if (active.length < 2) return null;
  const totalChars = active.reduce((n, b) => n + (Number(b.chars) || (b.summary ? b.summary.length : 0)), 0);
  const sorted = active.slice().sort((a, b) => (a.ord ?? a.created ?? 0) - (b.ord ?? b.created ?? 0));
  const pool = sorted.slice(0, Math.max(0, sorted.length - c.keepRecentBlocks));
  const cands = pool.filter((b) => !b.pinned && (b.tier || 1) < c.maxTier);
  if (cands.length < 2) return null;
  const exp = (b) => Number(b.expiresAt) > 0 ? Number(b.expiresAt) : (Number(b.created) || 0) + Number(c.summaryTtlMs || 0);
  const expiring = cands.some((b) => exp(b) - now < c.mergeSoonMs);
  if (totalChars <= c.summaryPoolChars || !expiring) return null;
  return cands.slice(0, c.maxBlocksPerMerge).map((b) => b.id);
}

// planEvict：只挑 tier === 1、state === 'active'、不在 protectedIds、且创建至今 >= minEvictAgeMs 的块。
// 最多 maxEvictPerRun 个（先淘汰最旧的）。tier >= 2 永不淘汰。返回 ids 数组。
export function planEvict(blocks, cfg = DEFAULTS, opts = {}) {
  const c = { ...DEFAULTS, ...cfg };
  const prot = (opts.protectedIds instanceof Set)
    ? opts.protectedIds
    : new Set(opts.protectedIds || []);
  const now = opts.now ?? Date.now();

  // 每个会话末尾 keepRecentBlocks 个冻结，不参与淘汰
  const recent = new Set();
  const bySid = new Map();
  for (const b of blocks) {
    if (b.state === 'forgotten') continue;
    if (!bySid.has(b.sid)) bySid.set(b.sid, []);
    bySid.get(b.sid).push(b);
  }
  for (const arr of bySid.values()) {
    arr.sort((a, b) => (a.ord ?? a.created ?? 0) - (b.ord ?? b.created ?? 0));
    for (const b of arr.slice(Math.max(0, arr.length - c.keepRecentBlocks))) recent.add(b.id);
  }

  const cand = blocks
    .filter((b) =>
      b.tier === 1 &&
      b.state === 'active' &&
      !b.pinned &&
      !prot.has(b.id) &&
      !recent.has(b.id) &&
      (now - (b.created ?? 0)) >= c.minEvictAgeMs
    )
    .sort((a, b) => (a.created ?? 0) - (b.created ?? 0));

  return cand.slice(0, c.maxEvictPerRun).map((b) => b.id);
}

// pickFoldSpan：选「最旧的一段」消息给折叠用（影子接线用）。
// 规则：第一条真人 user 消息（任务意图）不动；末尾 keepRecentMessages 条在保护窗内不动。
// 返回 {from, to}（左闭右开）；没有可折的返回 null。
export function pickFoldSpan(messages, cfg = DEFAULTS) {
  const c = { ...DEFAULTS, ...cfg };
  const list = Array.isArray(messages) ? messages : [];
  // 第一条真人 user 消息（任务意图）不管排在第几条都留下；它前面的（如 system）也跟着不动
  const first = list.findIndex((m) => m && m.role === 'user' && String(m?.source?.kind || '') !== 'mood-ledger');
  let start = first >= 0 ? first + 1 : 0;
  const keep = Math.max(0, Number(c.keepRecentMessages) || 0);
  const end = Math.max(start, list.length - keep);
  if (end <= start) return null;
  return { from: start, to: end };
}

// planSurfaceFold：在 DSH 会话 surface（可见历史）上选「最旧一段」来替换。
// surface.nodes 是事件 seq 数组；eventAt(seq) 返回事件。规则：
//   · 开头 system/developer 消息不动；已有折叠块（source.kind === 'compaction'）也不卷进来
//   · 末尾留 keepRecentMessages 个节点不折；折口必须落在真人 user 消息之前（不拆开 tool-call 与 tool/result）
// 返回 { from, to, count }（nodes 的下标，左闭右开）；没得折返回 null。
export function planSurfaceFold(nodes, eventAt, cfg = DEFAULTS, opts = {}) {
  const c = { ...DEFAULTS, ...cfg };
  if (!Array.isArray(nodes) || nodes.length < 3) return null;
  const evOf = (i) => { try { return eventAt(nodes[i]); } catch { return null; } };
  let first = 0;
  while (first < nodes.length) {
    const ev = evOf(first);
    if (!ev) { first++; continue; }
    if (ev.type === 'system/message' || ev.type === 'developer/message') { first++; continue; }
    if (ev.type === 'user/message') {
      const m = ev.data && (ev.data.message || ev.data);
      if (m && m.source && m.source.kind === 'compaction') { first++; continue; }
    }
    break;
  }
  const keep = Math.max(1, Number(c.keepRecentMessages) || 8);
  const cut = nodes.length - keep;
  if (cut <= first) return null;
  let end = -1;
  for (let i = cut; i > first; i--) {
    const ev = evOf(i);
    if (ev && ev.type === 'user/message') {
      const m = ev.data && (ev.data.message || ev.data);
      if (m && m.source && m.source.kind === 'user') { end = i; break; }
    }
  }
  if (end <= first) return null;
  // 可选：只压最近 days 天里的旧对话；起点往前找最近的真人 user 消息，不把半轮切进来
  const days = Number(opts.days) > 0 ? Number(opts.days) : 0;
  let start = first;
  if (days) {
    const now = Number(opts.now) || Date.now();
    const cutoff = now - days * 86400000;
    start = -1;
    for (let i = first; i < end; i++) {
      const ev = evOf(i);
      if (!ev || ev.type !== 'user/message') continue;
      const m = ev.data && (ev.data.message || ev.data);
      if (!m || !m.source || m.source.kind !== 'user') continue;
      if (typeof ev.time === 'number' && ev.time >= cutoff) { start = i; break; }
    }
    if (start < 0) return null;
  }
  if (start >= end) return null;
  return { from: start, to: end, count: end - start };
}

// planSurfaceForget：按年龄挑出「太久的记忆与摘要」整段（surface 前缀）来遗忘。
// 规则：开头 system/developer 不动；末尾 keepRecentMessages 保护；折口落到真人 user 前（不拆一轮）。
// 原话：event.time 早于 now - forgetAfterMs 即可忘；
// 摘要占位：看块的 expiresAt（opts.blockOf 取块；到期/块没了才可忘），过期时间可被提起延长。
export function planSurfaceForget(nodes, eventAt, cfg = DEFAULTS, opts = {}) {
  const c = { ...DEFAULTS, ...cfg };
  if (!Array.isArray(nodes) || nodes.length < 3) return null;
  const ageMs = Number(opts.ageMs) > 0 ? Number(opts.ageMs) : Number(c.forgetAfterMs);
  if (!(ageMs > 0)) return null;
  const now = Number(opts.now) || Date.now();
  const cutoff = now - ageMs;
  const blockOf = typeof opts.blockOf === 'function' ? opts.blockOf : () => null;
  const evOf = (i) => { try { return eventAt(nodes[i]); } catch { return null; } };
  const compId = (ev) => {
    if (!ev || ev.type !== 'user/message') return null;
    const m = ev.data && (ev.data.message || ev.data);
    const src = m && m.source;
    if (src && src.kind === 'compaction' && src.compactionId) return String(src.compactionId);
    return null;
  };
  const blockExpired = (cid) => {
    const b = blockOf(cid);
    if (b && b.state !== 'forgotten') {
      const exp = Number(b.expiresAt) > 0 ? Number(b.expiresAt) : (Number(b.created) || 0) + Number(c.summaryTtlMs || 0);
      return exp > 0 ? exp <= now : true;
    }
    return true; // 块没了/已忘 → 占位可清
  };
  const expired = (ev) => {
    if (!ev) return false;
    const cid = compId(ev);
    if (cid !== null && !cid.startsWith('forget-') && !cid.startsWith('forgotten-')) return blockExpired(cid);
    return typeof ev.time === 'number' && ev.time < cutoff;
  };
  const isLiveBlock = (ev) => {
    const cid = compId(ev);
    if (cid === null || cid.startsWith('forget-') || cid.startsWith('forgotten-')) return false;
    const b = blockOf(cid);
    return !!(b && b.state !== 'forgotten' && !blockExpired(cid));
  };
  let first = 0;
  while (first < nodes.length) {
    const ev = evOf(first);
    if (!ev) { first++; continue; }
    if (ev.type === 'system/message' || ev.type === 'developer/message') { first++; continue; }
    break;
  }
  const keep = Math.max(1, Number(c.keepRecentMessages) || 8);
  const cut = nodes.length - keep;
  if (cut <= first) return null;
  let i = first;
  while (i < cut) {
    const ev = evOf(i);
    if (!ev || !expired(ev)) break;
    i++;
  }
  if (i === first) return null;
  const userAt = (idx) => {
    const ev = evOf(idx);
    if (!ev || ev.type !== 'user/message') return false;
    const m = ev.data && (ev.data.message || ev.data);
    return !!(m && m.source && m.source.kind === 'user');
  };
  let end = -1;
  if (i >= cut) {
    for (let j = cut - 1; j > first; j--) {
      if (userAt(j)) { end = j; break; }
    }
  } else if (userAt(i)) {
    end = i;
  } else {
    for (let j = i; j < cut; j++) {
      if (userAt(j)) { end = j; break; }
      if (isLiveBlock(evOf(j))) { end = i; break; }
    }
  }
  if (end <= first) return null;
  return { from: first, to: end, count: end - first };
}

// 字词重合：判「这一轮的话有没有提到这张摘要」用（不算精确，只当一个提醒）。
// 2026-12-21 过滤高频虚词组成的二字词，减少「系统/配置」这类泛词带来的误续。
const STOP_CHARS = new Set('的了是我你他她它这那在有不和与及或也都就还要会能对到说去来子人们吧吗呢啊哦嗯把被让给从向为以于之其而且但所以已经还等个些');
function bigramsOf(s) {
  const t = String(s || '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) {
    const g = t.slice(i, i + 2);
    if (STOP_CHARS.has(g[0]) || STOP_CHARS.has(g[1])) continue;
    set.add(g);
  }
  return set;
}

// mentionsBlock：当轮的话跟摘要（或标题）的字词明显重合 → 算一次提起。
export function mentionsBlock(block, text) {
  const a = bigramsOf((block.topic || '') + '\n' + (block.summary || ''));
  const b = bigramsOf(text);
  if (a.size < 2 || b.size < 2) return false;
  let shared = 0;
  for (const g of b) if (a.has(g)) shared++;
  return shared >= 3 && shared / b.size >= 0.2;
}

function dayKeyOf(ts) {
  const d = new Date(ts);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

// touchBlock：被提起 → 到期时间 + mentionExtendMs；同一天累计不超过 mentionDailyCapMs（2026-12-21 主人定）。
// 返回新块头；今天已经加满则返回 null。
export function touchBlock(block, now = Date.now(), cfg = DEFAULTS) {
  const c = { ...DEFAULTS, ...cfg };
  const today = dayKeyOf(now);
  const used = block.lastMentionDay === today ? (Number(block.mentionExtendToday) || 0) : 0;
  const add = Math.min(c.mentionExtendMs, Math.max(0, c.mentionDailyCapMs - used));
  if (add <= 0) return null;
  const base = Math.max(Number(block.expiresAt) || 0, now);
  return { ...block, expiresAt: base + add, lastMentionDay: today, mentionExtendToday: used + add, mentions: (Number(block.mentions) || 0) + 1 };
}

// evictBlock：返回 state='forgotten' 的新块头（不改 tier、不删原文件——保留可逆与墓碑语义）。
export function evictBlock(block) {
  return { ...block, state: 'forgotten' };
}
