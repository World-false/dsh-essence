---
name: opencode-essence
description: "OpenCode 版 Essence 的产品定位、v2.7.0 实测宿主陷阱与本机排障入口。改动 opencode-essence、处理免费网关形态、多目录重复压缩、回退、子代理回送、工具/图片超窗、fork 继承或排查 OpenCode 会话时读。"
metadata:
  type: project
  updated: 2027-01-01
---

# OpenCode 版 Essence 定位与宿主陷阱

## 产品定位与明确边界（2026-12-30 拍板）

`opencode-essence/` 是 DSH Essence 面向 OpenCode V2（本机基线 v2.7.0）的**纯服务端 / CLI 插件**（CLI、TUI、桌面端共用），核心提示词与 DSH 标准模式基本逐字对齐，见 [[compression-prompts]]。用户当前主力使用 DSH 版，OpenCode 版也在用但频率很低。

- **仅标准模式 + 无自有 Agent 开关门闩**：OpenCode 的 `build` / `plan` 允许对话中途切换，不注册 `essence-*` Agent。默认对顶层主会话与 fork 子会话开启，`parentID && !fork` 识别普通子代理并跳过；按会话通过 `/essence on|off` 切换，策略提示词在 `context` 钩子按门闩推送，中途切原生 Agent 不断线。
- **自动压缩用 `text` 直接输出**：不考虑文本补丁方案；`tools` 临时会话虚拟工具循环仅记入 `opencode-essence/PLAN.md` 备选池，暂不实现。
- **状态与模型跟随**：结束状态收敛为二值（`completed` / `abnormal`）；压缩固定跟随当前会话选中的模型与思考强度（variant），不做独立摘要模型路由或思考档位降级。
- **主动压缩**：CLI `/essence-compact` 支持 `list`（空参默认）、单轮、`2-5`、`1-3, 6-8`、`all`，默认直接执行不做两步预览；分段压缩保留自动记忆且不抬高 `coversThroughTurn`，仅 `all` 清空记忆；原生 `/compact` 及超窗自动压缩经 `compaction` 钩子接管为 Essence 全量摘要。CLI 命令行允许与已有摘要半重叠（如先 `2-10` 再 `3-11`），现行规则为整段撤销旧摘要并释放未覆盖轮次，但新段生成会引用旧摘要正文，可能与还原轮次轻微重复（整段包住已有摘要可与 DSH 尺子行为一致）。
- **明确不做**：桌面 GUI（压缩页、设置页、横向尺子、预设隐藏）、头部缓存重排与去日期注入、Windows Git Bash 切换、主请求全套压力归档阶梯。

## OpenCode v2.7.0 实测宿主陷阱（详见 `opencode-essence/HOST-NOTES.md`）

1. **`ctx.session.generate` 附带全量未精简历史且无截断信号**：
   - 返回恒为 `{ text, tokens, cost }`，无 `finish`/`finishReason` 截断字段；默认自动沿用当前会话模型与 variant，写 `options.reasoningEffort` 会覆盖 variant。
   - 宿主会把**整场会话从第 1 轮至今的原始未精简历史**塞进 `event.messages` 再追加我们的 `prompt`。`generate` 钩子必须将 `event.messages` 裁成仅留末尾 `prompt` 消息，否则 M2 参考裁剪失效且严格模式删工具定义后易与旧工具块冲突。
   - 首轮结束后宿主自身会并发调用生成起标题，`generate` 钩子绝不能盲目 `shift()` 消费令牌，必须按末尾 `user` 消息正文与在途 `token.prompt` 精确匹配，不匹配原样放行。
2. **免费网关三档自适应形态（`strict → minimal → append`）**：
   - 付费/自定义渠道直走 `strict`（纯 Essence 系统词 + 0 工具）。
   - `opencode/muse-ember-1.1-free` 拒绝替换系统词或删光工具（`Free usage limit reached`），单行 `<env>Working directory: /</env>` 亦被拒；**实测多行 `<env>\n  Working directory: /\n</env>\n\n` + 纯 Essence 提示词 + 1 个空描述空参数 `read` 占位工具可通过校验**，单次压缩输入从 `append` 形态的 ~11.5K token 降至 ~500 token，消除 OpenCode 原版 27K 系统词与技能清单干扰。保留 `append` 作最终兜底。
3. **全局加载时多目录实例重复触发压缩**：
   - `session.execution.*`、`session.revert.committed`（显式提交时）与子代理 `session.inbox.enqueued` 均可能**不带 `event.location`**（`null`），常驻服务挂多个目录时每个实例都会收到事件；Windows 上 `Session.Info.location.directory` 与 `ctx.location.directory` 混用正反斜杠、大小写和 8.3 短路径（如 `F:/DEV-CA~1/...`）。必须先经 `realpathSync.native`（回退 `path.resolve`）规范化后再按会话所属目录过滤。
4. **轮末归档滞后**：
   - `context` 钩子的 `observe()` 只在下一轮发请求前运行，轮末触发自动压缩时归档尚未写入本轮助手回复与工具结果。须在 `refineStatuses()` 中同步把 `ctx.session.context()`（**旧→新**顺序，与 REST `GET /message` 的新→旧相反）里的已结束轮次写入归档并刷新指纹，避免压空回复或下一轮误触发 `HISTORY_CHANGED`。
5. **fork 分叉特征**：
   - `fork` 钩子载荷仅 `{ sessionID: 新会话 }`，须读子会话 `Info.fork` 取父 ID 与 `boundary`（`through` / `before`）；宿主不复制插件 `ctx.storage`。
   - 宿主复制消息到子会话时会**重新生成所有消息 ID**（须校验条数与正文一致后 1 对 1 重映射 `turnByUserId`，否则子会话首轮重编轮号），并在出站 provider 快照注入 `<fork-notice>`（`msg_fork_notice_*`）合成消息，须在切分与归档中跳过。
6. **命令输出通道限制**：
   - 插件命令返回值被宿主丢弃（HTTP 204）；失败与 `/essence-compact list` 即时多行目录走 `throw`（`CommandExecutionError`，界面显示在红框内），成功确认走 `ctx.session.synthetic({ resume: false })`（带 `[Essence 通知]` 前缀，切分/归档跳过，下一轮交付可见）；`opencode run` 单次运行不分发斜杠命令。
7. **宿主回退（Revert）与原生压缩区分（2026-12-30 实测，详见 `HOST-NOTES.md §15`）**：
   - 回退分两阶段：`POST /revert/stage` 仅设置 `info.revert`、不删消息，可经 `DELETE /revert` 取消——暂存期间绝不删 Essence 状态/归档，只暂停自动压缩；显式 `POST /revert/commit` 或暂存后发新消息才物理删除 `to` 及之后消息并触发 `session.revert.committed`。
   - 原生压缩截**头部**并在 `event.messages[0]` 留下 `<conversation-checkpoint>`（存储侧有 `type:"compaction", status:"completed"`），回退删**尾部**且无检查点。出站 snapshots 中 `<conversation-checkpoint>` 须按非用户轮跳过；尾部已知轮消失立即回滚，疑似全量回退至 0 时（无论 `nativeCompactThrough` 是否 `> 0`）须拉 `ctx.session.context()` 二次核对，拉取失败必须保守跳过（绝不未证实清零）。已持久化的 `memory.digest` 与 `summaries[].digest` 在读取和精简前须用当前 `turnDigests` 校验失效。
8. **子代理完成回送 `<background-result kind="subagent">`（2026-12-30 实测与归档约定）**：
   - 宿主以 `type:"synthetic"` 落库、出站映射为 `role:"user"` + `metadata.source:"subagent"` + `<background-result kind="subagent" ...>`。切分时按非用户轮跳过（不新起轮号、不进 `userTexts`）；精简时若位于已覆盖轮末尾且其后尚未有助手回复（刚唤醒主会话），必须原样透传，已有回复后可精简丢弃。
   - 双路径（`providerTurnRecord` / `storedTurnRecord`）复用同一解析器将其归档为所属轮的 `subagent_result` 工具记录（剥离外层标签存原文），使压缩与 `read_chat_turn`/`read_tool_call` 均能拿到原文；**只读标签属性与 `metadata`，绝不回退读存储侧独有的顶层 `info.description`**，保证双路径指纹一致、避免 `HISTORY_CHANGED` 误报，并同步纳入 `turnMessagesSignature`。
9. **出站 `tool-result` 报错、多块与 `file`/图片块结构（2026-12-30 实测，详见 `HOST-NOTES.md §16–§17`）**：
   - v2.7.0 出站 `block.result` 存在嵌套形态：报错为 `{ type: "error", value: { error: { type, message }, content: [] } }`；多块文本或 `read` 图片为 `{ type: "content", value: [{ type: "text", ... }, { type: "file", uri: "data:<mime>;base64,...", mime, name }] }`（与存储 `state.content` 逐字段、逐字一致）。
   - `resultTextOf()` 必须显式解包 `error.value.error` 与 `content.value`，并将 `file`/`image`/`media` 块及内联 `data:...;base64,...` 替换为短占位符（绝不可落入 `JSON.stringify`）：否则既会因双路径格式不一致导致 `observe()` 与 `refineStatuses()` 互相覆写、触发 `reconcileStaleDigests()` 反复清零记忆与全量重压（实机 `ses_d39b4d223ffedW21pvy4X13Vv7` 单场打出 151 次 `generate`），也会把数 MB 图片 base64 塞进压缩请求引发超窗（实机 `ses_d3982e609fferKCoJoN1vxssGK` 读 3.5MB `intro.gif` 炸出 324 万 tokens、拖慢后续主请求 TTFT）。
   - 两道防线：`observe()` 对已关闭轮次的纯工具结果格式差异（`isToolFormatOnlyDiff`）不覆写权威归档（保留子代理回送/新回复等真实结构增长检测）；`generateWithPurpose()` 与 `evaluate()` 遇到 `isContextOverflowError()` 立即标 `context_overflow` 抛出并跳出重试，绝不误判为 `shape_rejected` 回退到更长的 `append` 形态。

## 存储防错、缓存与实机成本样本（2026-12-30）

- **防错底线**：`storageGet` 读失败必须向上抛错而非静默当空值，门闩读失败不写缓存、运行时读失败不以空默认值覆写磁盘、分叉读父失败中止写入；加载状态/归档须校验容器字段形状。主动与原生压缩在调模型前先验存在已关闭轮（不回退取进行中尾轮）；分段压缩每段独立抓取一致快照与指纹；参考问答遇超限单轮改为跳过继续纳入更旧小轮；`runtimes`（跳过活跃会话）、`gateCache`、`sessionDirCache`、`stagedReverts` 均设 LRU 上限。
- **实机成本样本（单次样本，不可外推）**：`ses_d39e3d68affeAShYqIT053PUjw`（16 轮含 4 个子代理，`opencode/muse-ember-1.1-free`，`variant:"max"`，`compressionDelayTurns: 0`，`minimal` 形态）下，Essence 后台 `generate` 占总新输入 token 57.5%（73.8K / 128.3K）、思考 token 58.4%（18.3K / 31.4K）。在付费模型上搭配 `delay=0` 与高思考档位时需留意后台压缩成本。

## 本机挂载与排查指针

- 全局配置 `C:\Users\allen\.config\opencode\opencode.json` 已挂载 `G:/DSH 插件开发/dsh-slim/opencode-essence`；改代码后须重启 OpenCode 常驻后台服务生效。`opencode-essence/` 无独立 `.git` 目录，目前在父仓库中为未跟踪目录。
- 本机排查会话用只读 SQLite 查 `C:\Users\allen\.local\share\opencode\opencode.db`（`session_v2`、`session_message`、`session_part`、`kv` 中 `plugin:...` 键）及日志 `C:\Users\allen\.local\share\opencode\log\opencode.log`；注意 `opencode.db` 不保存临时 `generate` 的出站请求体，核对真实出站需挂本地 mock HTTP 服务抓包。
