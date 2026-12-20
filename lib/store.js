// store.mjs —— JSONL 存储层（append-only，可逆，可审计）
// 约定：
//   blocks.jsonl  存块头，只追加；同 id 后写覆盖前写；读取时跳过格式坏掉的行。
//   raw/<id>.json 存该块覆盖的原始消息（可逆：原文永远落盘，遗忘不删原文件）。
//   ledger.jsonl  记事件流（create / merge / forget / restore ...）。
// 只用 node: 内置模块；错误直接抛出，不悄悄吞掉。

import fs from 'node:fs';
import path from 'node:path';

// 追加一行 JSON。append-only 的核心写入原语。
function appendLine(filePath, obj) {
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

// 读取 JSONL：逐行解析，跳过空行与坏行（坏行不抛错——这是规格明确要求的"读取时跳过"）。
function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const content = fs.readFileSync(filePath, 'utf8');
  const out = [];
  for (const line of content.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      out.push(JSON.parse(s));
    } catch {
      // 坏行直接跳过，不影响其余行解析
    }
  }
  return out;
}

// 工厂：基于目录 dir 建一个存储句柄。目录不存在则自动创建。
export function createStore(dir) {
  const blocksFile = path.join(dir, 'blocks.jsonl');
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const rawDir = path.join(dir, 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.mkdirSync(path.dirname(blocksFile), { recursive: true });

  // 取某 id 最后写入的块头（后写覆盖前写，靠"读到末尾"实现）
  function getBlock(id) {
    let found = null;
    for (const b of readJsonl(blocksFile)) {
      if (b && typeof b.id === 'string' && b.id === id) found = b;
    }
    return found;
  }

  // 列出某会话的块头：按 id 去重（保留最后写入），再按 created 升序（最旧在前）。
  // sid 传 undefined 时返回全部会话。
  function listBlocks(sid) {
    const latest = new Map();
    for (const b of readJsonl(blocksFile)) {
      if (!b || typeof b.id !== 'string') continue;
      if (sid !== undefined && b.sid !== sid) continue;
      latest.set(b.id, b);
    }
    // 排序以 ord 为准（合并出的新块继承来源里最旧的 ord），没有 ord 才回落到 created
    return [...latest.values()].sort((a, b) => (a.ord ?? a.created ?? 0) - (b.ord ?? b.created ?? 0));
  }

  function appendBlock(block) {
    appendLine(blocksFile, block);
    return block;
  }

  // 原始消息落盘：一个块对应一份原始 JSON。
  function saveRaw(id, data) {
    fs.writeFileSync(path.join(rawDir, id + '.json'), JSON.stringify(data, null, 2), 'utf8');
  }

  // 取原始消息；不存在返回 null（不抛错，便于上层判断可逆链）。
  function getRaw(id) {
    const p = path.join(rawDir, id + '.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8')); // 解析失败会抛出——交由调用方感知损坏
  }

  // 在现有块头上打补丁并以"追加新行"的方式更新（仍保持 append-only + 后写覆盖）。
  function setState(id, patch) {
    const cur = getBlock(id);
    if (!cur) throw new Error('setState: block not found: ' + id);
    const next = { ...cur, ...patch };
    appendLine(blocksFile, next);
    return next;
  }

  function ledger(event) {
    appendLine(ledgerFile, event);
    return event;
  }

  function readLedger() {
    return readJsonl(ledgerFile);
  }

  return {
    appendBlock, getBlock, listBlocks,
    saveRaw, getRaw,
    setState, ledger, readLedger,
    // 暴露路径，便于影子对比时直接 diff 文件
    blocksFile, ledgerFile, rawDir,
  };
}
