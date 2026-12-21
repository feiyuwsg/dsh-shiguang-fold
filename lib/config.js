// config.mjs —— 默认参数（均可被调用方传入的 cfg 覆盖）
// 只用 node: 内置；导出具名对象 DEFAULTS。

const HOUR = 60 * 60 * 1000;   // 2026-12-21 主人定：摘要存续时间统一按小时写，避免单位错

export const DEFAULTS = {
  // 折叠层数封顶：tier 达到该值后不再参与合并（tier>=maxTier 停止）
  maxTier: 3,
  // 合并触发的字数预算：队首连续旧块摘要字数累计达到此值才触发一次合并
  blockBudgetChars: 3000,
  // 单次合并最多取几个块
  maxBlocksPerMerge: 4,
  // 合并后新块摘要的最大字符数，超出截断
  maxSummaryChars: 900,
  // 队列末尾保留最近 N 个块，永不参与合并/淘汰（保护"正在用"的内容）
  keepRecentBlocks: 4,
  // 单会话可见块头上限（供上层做 maxHeads 兜底触发）
  maxHeads: 24,
  // tier1 块创建至今至少存活这么久才可被真正遗忘（7 天）
  minEvictAgeMs: 7 * 24 * HOUR,
  // 单次淘汰最多处理几个块
  maxEvictPerRun: 3,
  // 消息层：折叠时保留最近多少条消息不动（保护窗；影子接线用）
  keepRecentMessages: 8,
  // 旧对话记忆的保留线（毫秒）：原话放满这么多时间就整段清出上下文（原文文件不删）。0 表示不自动遗忘。
  // 2026-12-21 主人定：对话保留 48 小时。
  forgetAfterMs: 48 * HOUR,
  // 摘要的底子时间（毫秒）：2026-12-21 主人定三天（摘要占得少，可以留久一点）。
  summaryTtlMs: 72 * HOUR,
  // 摘要每被提起一次延长的时长（2026-12-21 主人定：六小时）；同一天延长累计上限 24 小时。
  mentionExtendMs: 6 * HOUR,
  mentionDailyCapMs: 24 * HOUR,
  // 自动折叠提醒：当前 surface 字数超过这个数（且存在可压段）就注入一句提醒，每轮最多一次。
  nudgeChars: 100000,
  // 摘要池合并线（2026-12-21 主人定的触发之一）：活跃摘要合计字数超过它，就提醒合并旧摘要。
  summaryPoolChars: 4000,
  // 摘要池合并线（触发之二）：有旧摘要剩余寿命不足这么久（一天），就提醒合并它。
  mergeSoonMs: 24 * HOUR,
  // 数据目录（块头、账本、影子日志）。空 = 缺省放 <DSH_HOME 或 ~/.dsh>/storages/shiguang-fold；相对路径按工作目录解析。
  dataDir: '',
};
