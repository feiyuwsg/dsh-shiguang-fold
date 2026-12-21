// 拾光·折叠 · DSH 接线（0.1.0，影子模式）
// 影子模式：只在自己的 JSONL 里记账留痕，不改上下文、不接管注入。
// 摘要由模型（我）通过 fold_compress 工具交进来，插件不调模型。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStore } from './lib/store.js';
import { compressSegment, evictBlock, pickFoldSpan, planSurfaceFold, planSurfaceForget, mentionsBlock, touchBlock, pickSummaryMerge, mergeBlocks } from './lib/fold.js';
import { DEFAULTS } from './lib/config.js';

export const name = 'shiguang-fold';
export const inject = ['tools'];

function deepFreezeValue(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreezeValue(value[key]);
  }
  return value;
}
// 与 @deepseek-ai/dsh-llm 的 createUserMessage 等价：不依赖工作区外包解析。
function foldUserMessage(text) {
  return deepFreezeValue({
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'shiguang-fold' },
  });
}
function msgText(m) {
  if (!m) return '';
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && b.type === 'text' ? String(b.text || '') : '')).join('\n');
  return '';
}
function msgAllText(m) {
  if (!m) return '';
  const c = m.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && (b.type === 'text' || b.type === 'reasoning' || b.type === 'thinking') ? String(b.text || '') : '')).join('\n');
  return '';
}
function sidOf(agent) { return String(agent?.session?.id || agent?.session?.header?.id || ''); }
function cwdOf(agent) { return String(agent?.session?.header?.cwd || agent?.session?.cwd || ''); }

// 从一条会话事件里取出消息对象
function eventMessage(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.type !== 'user/message' && ev.type !== 'assistant/message' && ev.type !== 'tool/result') return null;
  const m = ev.data && (ev.data.message || ev.data);
  return m && typeof m === 'object' ? m : null;
}

// 当前上下文：只取 surface 上还在的消息（折叠/遗忘后的占位也在其中；被替换的原话不在）
export function surfaceMessages(agent) {
  try {
    const s = agent && agent.session;
    if (!s || !s.surface || !Array.isArray(s.surface.nodes) || typeof s.eventAt !== 'function') return null;
    const out = [];
    for (const seq of s.surface.nodes) {
      const m = eventMessage(s.eventAt(seq));
      if (m) out.push(m);
    }
    return out;
  } catch { return null; }
}

// 兜底：从会话事件里取整段历史消息（surface API 不在时用；已经替换掉的原话也会被算进来）
function historyMessages(agent) {
  try {
    const s = agent && agent.session;
    if (!s || typeof s.snapshotEvents !== 'function') return null;
    const evs = s.snapshotEvents();
    if (!Array.isArray(evs)) return null;
    const out = [];
    for (const ev of evs) {
      const m = eventMessage(ev);
      if (m) out.push(m);
    }
    return out;
  } catch { return null; }
}

export function apply(ctx, config = {}) {
  const mode = String(process.env.DSH_FOLD_MODE || config.mode || 'active'); // active：真替换上下文；shadow：只记
  const cfg = { ...DEFAULTS, ...(config || {}) };
  // 数据目录：不绑定任何骨架；config.dataDir 可指定，缺省放 DSH 自己的 ~/.dsh/storages/shiguang-fold
  const dirOf = (base) => {
    const custom = cfg.dataDir ? String(cfg.dataDir).trim() : '';
    if (custom) return path.isAbsolute(custom) ? custom : path.resolve(base || process.cwd(), custom);
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    return path.join(home, 'storages', 'shiguang-fold');
  };
  const stores = new Map();
  const snaps = new Map(); // sid -> { turn, step, messages }
  const nudged = new Set(); // sid:turn，自动折叠提醒每轮只发一次
  const storeOf = (base) => {
    if (!stores.has(base)) stores.set(base, createStore(dirOf(base)));
    return stores.get(base);
  };
  const logLine = (base, obj) => {
    try {
      fs.mkdirSync(dirOf(base), { recursive: true });
      fs.appendFileSync(path.join(dirOf(base), '影子.jsonl'), JSON.stringify({ t: Date.now(), ...obj }) + '\n', 'utf8');
    } catch { /* 记不上不影响主流程 */ }
  };

  // 找 surface 上某条折叠摘要的占位消息（source.kind === 'compaction' 且 compactionId === blockId）
  const placeholderSeq = (session, blockId) => {
    try {
      const nodes = session && session.surface && session.surface.nodes;
      if (!Array.isArray(nodes)) return null;
      for (const seq of nodes) {
        const ev = session.eventAt(seq);
        if (!ev || ev.type !== 'user/message') continue;
        const m = ev.data && (ev.data.message || ev.data);
        const src = m && m.source;
        if (src && src.kind === 'compaction' && src.compactionId === blockId) return seq;
      }
    } catch { /* ignore */ }
    return null;
  };

  // 把 surface 上一个占位消息改写成一句「已遗忘」的小字（原文文件不动）
  const blankPlaceholder = (session, block, base, sid) => {
    if (!session || typeof session.append !== 'function') return false;
    const seq = placeholderSeq(session, block.id);
    if (seq == null) return false;
    try {
      session.append('user/message', {
        role: 'user',
        id: crypto.randomUUID(),
        content: [{ type: 'text', text: '〖旧摘要已遗忘〗' }],
        source: { kind: 'compaction', compactionId: 'forgotten-' + block.id },
      }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      });
      return true;
    } catch (err) {
      logLine(base, { sid, ev: 'forget-placeholder-fail', id: block.id, err: String((err && err.message) || err) });
      return false;
    }
  };

  // 到龄遗忘：surface 上太旧的整段记忆/旧摘要 → 换成一个遗忘占位；块头改 forgotten、记墓碑
  const forgetAged = (agent, base, sid, store, msgs) => {
    try {
      // 提起：看上一个用户消息之后所有 assistant 的思考（reasoning）和正文，逐条查——有没有复述摘要或带上块号前八位「引 xxxx」；合上就延（同一天累计封顶）
      try {
        const list = Array.isArray(msgs) ? msgs : [];
        let start = 0;
        for (let k = list.length - 1; k >= 0; k--) {
          const m = list[k];
          if (m && m.role === 'user' && m.source && m.source.kind === 'user') { start = k + 1; break; }
        }
        const texts = [];
        for (let k = start; k < list.length; k++) {
          const m = list[k];
          if (m && m.role === 'assistant') { const t = msgAllText(m); if (t) texts.push(t.slice(-20000)); }
        }
        if (texts.length) {
          for (const b of store.listBlocks(sid)) {
            if (!b || b.state === 'forgotten') continue;
            const shortId = String(b.id || '').slice(0, 8);
            let hit = false;
            for (const t of texts) {
              if ((shortId && t.includes(shortId)) || mentionsBlock(b, t)) { hit = true; break; }
            }
            if (!hit) continue;
            const next = touchBlock(b, Date.now(), cfg);
            if (next) {
              store.setState(b.id, next);
              store.ledger({ type: 'touch', id: b.id, sid, t: Date.now(), expiresAt: next.expiresAt });
            }
          }
        }
      } catch { /* 提起判定失败不影响遗忘主流程 */ }
      const session = agent && agent.session;
      if (!session || !session.surface || !Array.isArray(session.surface.nodes)) return;
      if (typeof session.eventAt !== 'function' || typeof session.append !== 'function') return;
      const nodes = session.surface.nodes;
      const plan = planSurfaceForget(nodes, (s) => session.eventAt(s), cfg, { blockOf: (id) => store.getBlock(id) });
      if (!plan) return;
      const seqs = nodes.slice(plan.from, plan.to);
      if (!seqs.length) return;
      const gone = new Set();
      for (const seq of seqs) {
        const ev = session.eventAt(seq);
        if (!ev || ev.type !== 'user/message') continue;
        const m = ev.data && (ev.data.message || ev.data);
        const src = m && m.source;
        if (src && src.kind === 'compaction' && src.compactionId) gone.add(src.compactionId);
      }
      session.append('user/message', {
        role: 'user',
        id: crypto.randomUUID(),
        content: [{ type: 'text', text: '〖记忆已遗忘〗更早的对话已从上下文移除（原文仍在会话文件里）。' }],
        source: { kind: 'compaction', compactionId: 'forget-' + crypto.randomUUID() },
      }, {
        surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
        sourceEventSeqs: seqs,
      });
      logLine(base, { sid, ev: 'forget', fromSeq: seqs[0], toSeq: seqs[seqs.length - 1], count: seqs.length });
      for (const id of gone) {
        const b = store.getBlock(id);
        if (b && b.state !== 'forgotten') {
          store.setState(id, evictBlock(b));
          store.ledger({ type: 'forget', id, sid, t: Date.now(), mode, reason: 'aged' });
        }
      }
    } catch (err) {
      logLine(base, { sid, ev: 'forget-fail', err: String((err && err.message) || err) });
    }
  };

  // pre-step：只快照、只记统计，绝不动 decision
  ctx.on('agent/pre-step', async (event, next) => {
    const decision = await next();
    try {
      if (decision && decision.kind === 'reject') return decision;
      if (event && event.signal && event.signal.aborted) return decision;
      const sid = sidOf(event && event.agent), base = cwdOf(event && event.agent);
      const surface = surfaceMessages(event && event.agent);
      const hist = surface === null ? historyMessages(event && event.agent) : null;
      const msgs = surface ?? hist ?? (Array.isArray(decision && decision.messages) ? decision.messages : (Array.isArray(event && event.messages) ? event.messages : []));
      if (!sid || !base) return decision;
      snaps.set(sid, { turn: event.turn, step: event.step, messages: msgs });
      if (event.step === 1) {
        const chars = msgs.reduce((n, m) => n + msgText(m).length, 0);
        const by = { user: 0, assistant: 0, tool: 0, system: 0, other: 0 };
        for (const m of msgs) { const r = m && m.role; by[r] = (by[r] || 0) + 1; }
        const span = pickFoldSpan(msgs, cfg);
        logLine(base, { sid, turn: event.turn, step: 1, mode, msgs: msgs.length, chars, estTokens: Math.ceil(chars / 2), by, span });
        forgetAged(event && event.agent, base, sid, storeOf(base), msgs);
        // 自动折叠提醒：上下文偏长且存在可压段时，给下一步注入一句（每轮一次）
        if (chars > cfg.nudgeChars && !nudged.has(sid + ':' + event.turn)) {
          try {
            const agent = event && event.agent;
            const session = agent && agent.session;
            let canFold = false;
            if (session && session.surface && Array.isArray(session.surface.nodes) && typeof session.eventAt === 'function') {
              const plan = planSurfaceFold(session.surface.nodes, (s) => session.eventAt(s), cfg, {});
              canFold = !!plan;
            }
            if (canFold && typeof agent.inject === 'function') {
              nudged.add(sid + ':' + event.turn);
              const message = foldUserMessage('〖折叠提醒〗当前上下文约 ' + chars + ' 字（约 ' + Math.ceil(chars / 2) + ' token），偏长了。先调 fold_status 看能不能压与可压段，再用 fold_compress 把已经结束的旧段压成摘要（摘要自己写，别编）。');
              agent.inject(message);
              logLine(base, { sid, ev: 'nudge', turn: event.turn, chars });
            }
          } catch (err) {
            logLine(base, { sid, ev: 'nudge-fail', turn: event.turn, err: String((err && err.message) || err) });
          }
        }
        // 摘要池合并提醒：池总字数超线，或有旧摘要不到一天到期（每轮一次）
        try {
          const store = storeOf(base);
          const mergeIds = pickSummaryMerge(store.listBlocks(sid), cfg, Date.now());
          if (mergeIds && !nudged.has('merge:' + sid + ':' + event.turn)) {
            const agent = event && event.agent;
            if (agent && typeof agent.inject === 'function') {
              nudged.add('merge:' + sid + ':' + event.turn);
              const message = foldUserMessage('〖摘要合并提醒〗摘要池该合并了（合计超过 ' + cfg.summaryPoolChars + ' 字，且有旧摘要剩余不足一天）。先调 fold_status 看候选，再调 fold_merge 把最旧的那几张合成一张更短的（摘要自己写，只合并不新编）。');
              agent.inject(message);
              logLine(base, { sid, ev: 'merge-nudge', turn: event.turn, cands: mergeIds.length });
            }
          }
        } catch (err) {
          logLine(base, { sid, ev: 'merge-nudge-fail', turn: event.turn, err: String((err && err.message) || err) });
        }
      }
    } catch { /* 影子记账失败不影响主流程 */ }
    return decision;
  });

  // 工具：模型（我）写好摘要交进来；影子模式下只落自己的 JSONL
  const tool = {
    name: 'fold_compress',
    description: '把本会话最旧的一段对话按你写的摘要压成块：老对话就在上下文里被这条摘要替换掉（active）；影子模式只落 JSONL。摘要由你写：说清这段聊了什么、定了什么、还有什么没完；别编、别加原话里没有的。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '你写的摘要（这段对话的要点）' },
        topic: { type: 'string', description: '可选，一句话标题' },
        days: { type: 'number', description: '可选：只压最近这些天里的旧对话，更早的部分保持不动' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      try {
        const sid = sidOf(exec && exec.agent), base = cwdOf(exec && exec.agent);
        if (!sid || !base) return { ok: false, reason: '没拿到会话或工作目录' };
        const summary = String((args && args.summary) || '').trim();
        if (!summary) return { ok: false, reason: 'summary 为空' };
        const session = exec && exec.agent && exec.agent.session;
        const store = storeOf(base);
        const blocks = store.listBlocks(sid);
        let picked = null, sig = '', seqs = null, spanInfo = null;
        const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null;
        if (nodes && typeof session.eventAt === 'function') {
          const plan = planSurfaceFold(nodes, (s) => session.eventAt(s), cfg, { days: args && args.days });
          if (!plan) return { ok: false, reason: '没有可折的旧对话（不足一轮或都在保护窗内）' };
          seqs = nodes.slice(plan.from, plan.to);
          picked = seqs.map((s) => { const ev = session.eventAt(s); if (!ev) return null; return (ev.data && (ev.data.message || ev.data)) || null; }).filter(Boolean);
          if (!picked.length) return { ok: false, reason: '这段没有可读消息' };
          sig = crypto.createHash('sha1').update(seqs.join(',') + '|' + picked.map(msgText).join('\u001f')).digest('hex').slice(0, 12);
          spanInfo = { fromSeq: seqs[0], toSeq: seqs[seqs.length - 1], count: seqs.length };
        } else {
          const snap = snaps.get(sid);
          const msgs = surfaceMessages(exec && exec.agent) ?? (snap && snap.messages) ?? historyMessages(exec && exec.agent) ?? [];
          const span = pickFoldSpan(msgs, cfg);
          if (!span) return { ok: false, reason: '没有可折的旧消息（都在保护窗内）' };
          picked = msgs.slice(span.from, span.to);
          sig = crypto.createHash('sha1').update(picked.map(msgText).join('\u001f')).digest('hex').slice(0, 12);
          spanInfo = { from: span.from, to: span.to, count: picked.length };
        }
        const dup = blocks.find((b) => b.state === 'active' && b.spanSig === sig);
        if (dup) return { ok: false, reason: '这段已经压过了', id: dup.id };
        const block = await compressSegment(sid, picked, () => summary, cfg);
        block.rawRef = null; // 不留原文引用
        block.spanSig = sig;
        block.topic = String((args && args.topic) || '').slice(0, 60);
        block.preview = { count: picked.length, first: msgText(picked[0]).slice(0, 40), last: msgText(picked[picked.length - 1]).slice(0, 40) };
        if (seqs) block.surface = { fromSeq: seqs[0], toSeq: seqs[seqs.length - 1] };
        store.appendBlock(block);
        store.ledger({ type: 'create', id: block.id, sid, chars: block.chars, t: Date.now(), mode });
        let replaced = false, replaceError = '';
        if (mode !== 'shadow' && seqs && session && typeof session.append === 'function') {
          const shortId = block.id.slice(0, 8);
          const text = '〖折叠块 ' + block.id + '〗以下是已被压缩的旧对话摘要：\n' + summary + '\n（用到这张摘要时，在思考里带上「引 ' + shortId + '」）';
          try {
            session.append('user/message', {
              role: 'user',
              id: crypto.randomUUID(),
              content: [{ type: 'text', text }],
              source: { kind: 'compaction', compactionId: block.id },
            }, {
              surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs[seqs.length - 1] },
              sourceEventSeqs: seqs,
            });
            replaced = true;
          } catch (err) { replaceError = String((err && err.message) || err); }
        }
        const nowT = Date.now();
        const expOf = (b) => Number(b.expiresAt) > 0 ? Number(b.expiresAt) : (Number(b.created) || 0) + Number(cfg.summaryTtlMs || 0);
        const ids = store.listBlocks(sid)
          .filter((b) => b && b.state !== 'forgotten' && !b.pinned && expOf(b) <= nowT)
          .map((b) => b.id);
        const evicted = [];
        for (const id of ids) {
          const cur = store.getBlock(id);
          if (!cur) continue;
          store.setState(id, evictBlock(cur));
          blankPlaceholder(session, cur, base, sid);
          store.ledger({ type: 'forget', id, sid, t: Date.now(), mode });
          evicted.push(id);
        }
        return { ok: true, mode, id: block.id, chars: block.chars, span: spanInfo, replaced, replaceError, evicted };
      } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
      }
    },
  };
  ctx.effect(() => ctx.tools.register(tool));

  // 工具：看折叠状态——上下文多大、有哪些活跃摘要块、有没有可压段
  const statusTool = {
    name: 'fold_status',
    description: '看折叠状态：当前会话的消息数、字数、估算 token，活跃摘要块（id 前八位、过期时间），以及有没有可压的旧段。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '可选：只看最近这些天内的可压段' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      try {
        const sid = sidOf(exec && exec.agent), base = cwdOf(exec && exec.agent);
        if (!sid || !base) return { ok: false, reason: '没拿到会话或工作目录' };
        const snap = snaps.get(sid);
        const msgs = surfaceMessages(exec && exec.agent) ?? (snap && snap.messages) ?? historyMessages(exec && exec.agent) ?? [];
        const chars = msgs.reduce((n, m) => n + msgText(m).length, 0);
        const allBlocks = storeOf(base).listBlocks(sid);
        const blocks = allBlocks.filter((b) => b && b.state !== 'forgotten');
        const summaryChars = blocks.reduce((n, b) => n + (Number(b.chars) || (b.summary ? b.summary.length : 0)), 0);
        const mergeIds = pickSummaryMerge(allBlocks, cfg, Date.now());
        const session = exec && exec.agent && exec.agent.session;
        let foldable = null;
        if (session && session.surface && Array.isArray(session.surface.nodes) && typeof session.eventAt === 'function') {
          const plan = planSurfaceFold(session.surface.nodes, (s) => session.eventAt(s), cfg, { days: args && args.days });
          if (plan) foldable = { count: plan.to - plan.from, fromSeq: session.surface.nodes[plan.from], toSeq: session.surface.nodes[plan.to - 1] };
        }
        return {
          ok: true, messages: msgs.length, chars, estTokens: Math.ceil(chars / 2),
          blocks: blocks.map((b) => ({ id: String(b.id || '').slice(0, 8), chars: b.chars, expiresAt: b.expiresAt ? new Date(b.expiresAt).toISOString() : null })),
          summaryChars, mergeDue: !!mergeIds,
          mergeCandidates: mergeIds ? mergeIds.map((x) => String(x).slice(0, 8)) : [],
          foldable,
        };
      } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
      }
    },
  };
  ctx.effect(() => ctx.tools.register(statusTool));

  // 工具：把最旧的几张摘要合并成一张更短的（摘要由我写；旧摘要的占位被新摘要替换）
  const mergeTool = {
    name: 'fold_merge',
    description: '把摘要池里最旧的几张摘要合并成一张更短的摘要块：拿旧摘要当材料重新写短，旧摘要的占位从上下文里被新摘要替换。summary 由你写：只合并这几张摘要的内容，不新编。',
    parameters: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: '合并后的摘要（更短）' },
      },
      required: ['summary'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      try {
        const sid = sidOf(exec && exec.agent), base = cwdOf(exec && exec.agent);
        if (!sid || !base) return { ok: false, reason: '没拿到会话或工作目录' };
        const summary = String((args && args.summary) || '').trim();
        if (!summary) return { ok: false, reason: 'summary 为空' };
        const store = storeOf(base);
        const all = store.listBlocks(sid);
        const ids = pickSummaryMerge(all, cfg, Date.now());
        if (!ids || ids.length < 2) return { ok: false, reason: '没到合并条件（摘要池不大、没有快到期旧摘要，或可合块不足两张）' };
        const res = await mergeBlocks(all, ids, () => summary, cfg);
        if (!res || !res.ok) return { ok: false, reason: 'mergeBlocks 失败' };
        const block = res.block;
        block.expiresAt = Date.now() + Number(cfg.summaryTtlMs || 0);
        const session = exec && exec.agent && exec.agent.session;
        const nodes = session && session.surface && Array.isArray(session.surface.nodes) ? session.surface.nodes : null;
        let seqs = null;
        if (nodes && typeof session.eventAt === 'function') {
          const pos = ids.map((id) => placeholderSeq(session, id)).filter((x) => x != null).map((s) => nodes.indexOf(s)).filter((k) => k >= 0).sort((a, b) => a - b);
          let okSpan = pos.length >= 2;
          for (let k = pos[0]; okSpan && k <= pos[pos.length - 1]; k++) {
            const ev = session.eventAt(nodes[k]);
            const m = ev && ev.type === 'user/message' && (ev.data && (ev.data.message || ev.data));
            const src = m && m.source;
            if (!(src && src.kind === 'compaction')) okSpan = false;
          }
          if (okSpan) seqs = nodes.slice(pos[0], pos[pos.length - 1] + 1);
        }
        if (mode !== 'shadow' && !seqs) return { ok: false, reason: '选中的摘要占位不在同一段，没法替换' };
        if (seqs) block.surface = { fromSeq: seqs[0], toSeq: seqs[seqs.length - 1] };
        store.appendBlock(block);
        store.ledger({ type: 'merge', id: block.id, sid, sources: ids, chars: block.chars, t: Date.now(), mode });
        for (const id of ids) {
          const cur = store.getBlock(id);
          if (cur && cur.state !== 'forgotten') store.setState(id, evictBlock(cur));
        }
        let replaced = false, replaceError = '';
        if (mode !== 'shadow' && seqs && session && typeof session.append === 'function') {
          const shortId = block.id.slice(0, 8);
          const text = '〖折叠块 ' + block.id + '〗以下是已被压缩的旧对话摘要：\n' + summary + '\n（用到这张摘要时，在思考里带上「引 ' + shortId + '」）';
          try {
            session.append('user/message', {
              role: 'user',
              id: crypto.randomUUID(),
              content: [{ type: 'text', text }],
              source: { kind: 'compaction', compactionId: block.id },
            }, { surfaceOp: { op: 'replace', startSeq: seqs[0], endSeq: seqs[seqs.length - 1] }, sourceEventSeqs: seqs });
            replaced = true;
          } catch (err) { replaceError = String((err && err.message) || err); }
        }
        return { ok: true, mode, id: block.id, chars: block.chars, sources: ids, replaced, replaceError };
      } catch (err) {
        return { ok: false, reason: String((err && err.message) || err) };
      }
    },
  };
  ctx.effect(() => ctx.tools.register(mergeTool));
}
