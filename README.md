# dsh-shiguang-fold

给 DSH 会话装一层会遗忘的上下文：把已经结束的旧对话压成摘要块，摘要由模型自己写，插件只负责存块、替换占位、按时间和提及情况续期或遗忘。不联网，不调模型。

## 它做什么

- 三个工具：`fold_status`（看上下文大小、活跃摘要、可压段）、`fold_compress`（把最旧一段旧对话压成你写的摘要）、`fold_merge`（把池子里最旧的几张摘要合并成一张更短的）。
- 自动提醒：当前上下文（DSH surface）超过 `nudgeChars` 且存在可压段时注入折叠提醒；摘要池合计超过 `summaryPoolChars`，或有旧摘要剩余寿命不足 `mergeSoonMs` 时注入合并提醒。每轮各最多一次。
- 到期遗忘：旧对话原话保留 `forgetAfterMs`（默认 48 小时）后整段换成遗忘占位；摘要底子 `summaryTtlMs`（默认 72 小时）。模型在两段对话内提及某块（块号前八位，或与摘要的字词重合）会续期 `mentionExtendMs`（默认 6 小时），同一天累计最多 `mentionDailyCapMs`（默认 24 小时）。原文文件不动。
- 模式：`active`（默认，真实替换上下文里的旧段）与 `shadow`（只记账）。用环境变量 `DSH_FOLD_MODE` 或插件 config 的 `mode` 切换。

## 安装

DSH 的插件页选 Add plugin，指向本目录；或 `npm pack` 后用生成的包。装完重启 DSH。

## 配置

`lib/config.js` 的 `DEFAULTS`，可在 bundle patch 的 `config` 里覆盖任意项：

| 项 | 默认 | 意思 |
|---|---|---|
| mode | active | active 真替换；shadow 只记 |
| dataDir | 空 | 数据目录；空则 <DSH_HOME 或 ~/.dsh>/storages/shiguang-fold |
| maxTier | 3 | 合并层数封顶 |
| blockBudgetChars | 3000 | 队首旧摘要累计到这个字数才触发合并 |
| maxBlocksPerMerge | 4 | 单次合并最多取几张 |
| maxSummaryChars | 900 | 合并后摘要上限 |
| keepRecentBlocks | 4 | 最近 N 个块不参与合并/淘汰 |
| maxHeads | 24 | 单会话可见块头上限 |
| minEvictAgeMs | 7 天 | tier1 块至少活这么久才可被遗忘 |
| maxEvictPerRun | 3 | 单次淘汰最多几个 |
| keepRecentMessages | 8 | 消息层保护窗 |
| forgetAfterMs | 48 小时 | 原话保留线，0 表示不自动遗忘 |
| summaryTtlMs | 72 小时 | 摘要底子时间 |
| mentionExtendMs | 6 小时 | 每次提及续期 |
| mentionDailyCapMs | 24 小时 | 同日续期封顶 |
| nudgeChars | 100000 | 当前上下文（surface）字数超过这个数发折叠提醒 |
| summaryPoolChars | 4000 | 摘要池合计字数超过这个数提醒合并 |
| mergeSoonMs | 24 小时 | 有摘要剩余寿命不足这个数提醒合并 |

## 数据写在哪

`<DSH_HOME>/storages/shiguang-fold/`：`blocks.jsonl`（块头）、`ledger.jsonl`（事件）、`影子.jsonl`（每轮统计）。会话原文在 DSH 的会话文件里，插件不删。

## 自测

```bash
node --test
```

需要 Node 22 以上。

## 已知

- 摘要质量取决于写它的模型；插件不调模型，也不会替你写摘要。
- 提及判定是启发式（块号前八位、与摘要的中文字词重合），不是语义理解，会漏判也会误判。
- active 模式的替换依赖 DSH 0.3 的会话 surface API（`session.surface` / `session.append` 的 `surfaceOp`），换大版本可能失效。
- 折叠块到期后会变成「〖旧摘要已遗忘〗」占位；想留住某张摘要，在对话里继续用到它即会续期。
- 提醒和 `fold_status` 的字数只算当前 DSH surface 上还在的消息；被折叠或遗忘的原话不再计入。
