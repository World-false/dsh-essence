# opencode-essence

把 DeepSeek Harness 的 Essence（原 Slim，`dsh-essence`）移植到 **OpenCode V2** 的服务端插件。核心效果与 DSH 版保持一致：**历史问答原文保留、每轮自动压缩维护工作记忆、工具过程精简后可回查、主动压缩替换区间**；不修改 OpenCode 原生会话存储。

当前版本 0.1.0，基于 OpenCode V2 插件 API（本机实测基线 v2.7.0，宿主事实见 `HOST-NOTES.md`）。

> **定位说明**：产品为「纯服务端单开关模式」（无自有 Agent、`/essence on|off` 按会话切换、压缩模型与思考强度跟随会话）。M1–M4（架构切换、长会话稳健性、命令行范围主动压缩、fork 记忆继承）均已于 2026-12-30 落地并经本机 v2.7.0 哨兵实测（`HOST-NOTES.md` §11–§13）。

## 当前已实现（v0.1.0，如实对应 `src/` 代码）

| 能力 | 现实现 | 说明 |
|---|---|---|
| 启用方式 | 开关门闩（无自有 Agent）：会话分类（顶层/fork 子会话默认开，普通子代理跳过）× 按会话开关存储（`essence:v1:<sid>:switch`，缺省开） | 插件加载即对顶层主会话生效；会话内用 `/essence on` / `/essence off` 按会话切换，空参 `/essence` 查看当前状态；中途切原生 `build`/`plan` 等 Agent 不断线；策略提示词在 `context` 钩子按门闩推送，关闭后下一请求干净消失 |
| 请求精简 | 会话 `context` 钩子改写出站 provider 消息 | 只影响出站请求、不改存储；已覆盖的已结束轮次只保留问答并加标签 `[第 N 轮 · 工具调用 X 次 · 中途汇报 Y 次]`，工具调用/结果与推理整轮省略（配对不拆）；正常结束轮同时省略与工具同消息的中途汇报（计数留标签、原文可回查）；未正常结束轮保留并追加二值状态提示（只说本轮未正常结束，不区分中断原因）；补充记忆插在覆盖边界后第一轮之前，无此轮时置于快照末尾，**仅当 `1..coversThroughTurn` 全部轮次均已被摘要覆盖时才跳过记忆注入**（部分摘要触及边界时仍保留记忆供更早未摘要轮次使用）。未启用/普通子代理会话：移除历史工具、不精简、不注入 |
| 结束状态 | `session.execution.*` 事件 + 存储消息 `idle.outcome`（二值：`completed` / `abnormal`） | 正常结束关闭压缩单位；未正常结束轮与下次正常结束轮同组压缩 |
| 自动压缩 | 事件触发 + `ctx.session.generate`（`text` 直接输出整份记忆），`generate` 钩子按原始 `prompt` 精确匹配令牌后注入压缩系统提示并仅保留最后 1 条 `prompt` 消息（剥离宿主默认附带的旧会话原始历史；非 Essence 请求如标题生成原样放行） | 英文工作记忆提示词移植自 DSH（`## Memory` 开头）；多目录全局加载时按规范化目录（优先 `realpathSync.native`、兼容 Windows 8.3 短路径与大小写）仅由会话所属目录实例调度；轮末同步已结束轮次存储消息（含助手回复与工具结果）至归档并刷新指纹；按压缩单位串行推进、失败不跳过更早单位；参考问答按 `compressionHistoryMaxChars`/`compressionHistoryMaxTurns` 整轮预算裁剪（优先保留最近轮次、不拆轮、日志记录裁剪情况）；失败分类持久化（`shape_rejected` / `format_or_drift` / `persistent`、尝试次数、受影响单位与最后错误时间），耗尽后仅在出现更新的正常结束轮时再试一次；**三档生成形态学习持久化（`strict` → `minimal` → `append`）**；**压缩模型与思考强度（variant）固定跟随会话当前值** |
| 主动压缩 | 命令 `/essence-compact`（`list` / 无参默认目录、单轮、`2-5`、`1-3, 6-8`、`all`）+ OpenCode 原生压缩钩子接管 | 支持单轮、单区间、多独立区间、重压已有摘要及 `all` 全量（`all` 合并为单段并重置记忆；分段压缩保留自动记忆且不抬高 `coversThroughTurn`，避免漏压更早/中间未覆盖轮）；重叠旧摘要整段替换不交叠；提交前逐段校验指纹，任一段漂移整批拒绝且零写入。非法参数（倒序/越界/重叠/重复等）抛错并报用法与当前总轮数。输出通道：`list`（及无参）经抛错通道即时返回可复制多行目录（HOST-NOTES §12），失败抛错，成功确认经合成消息（`resume:false`）于下一轮可见 |
| 历史回查工具 | `read_chat_turn` / `read_tool_call`（读 `context` 钩子观察归档存入 `ctx.storage`） | `list` / `search`（中英文关键词）/ `tools` / 全文概览；工具参数与结果全文。原生压缩移除旧消息后仍可回查（归档在插件侧）。仅在 Essence 会话中可见（`context` 钩子在非 Essence 会话删除这两个工具） |
| 持久化 | `ctx.storage` 按会话键存状态/归档/开关（`essence:v1:<sid>:state\|archive\|switch`）；每轮 SHA-256 指纹 | 历史变化时校验失败不提交；记忆覆盖进度 `coversThroughTurn` 与开关状态持久化，重启可恢复。命令确认类合成通知（`[Essence 通知]`）与宿主 fork 提示（`<fork-notice>` / `msg_fork_notice_*`）均识别并跳过，不占轮号（HOST-NOTES §11、§13） |
| fork 继承 | `ctx.session.hook("fork")` 深拷贝父会话状态/归档/开关至子会话键并按分叉点裁剪 | 优先从父会话内存运行时同步深拷贝（否则读存储）；`through` 全量保留、`before:M` 按父存储消息顺序（旧→新）严格裁剪界前轮次、丢弃跨界摘要、越界记忆清空并将 `coversThroughTurn` 收紧到裁剪后的 `nativeCompactThrough`、清理失效退避状态、`nextTurn` 置为「界内最大轮号 + 1」；同步把父用户消息 ID 1 对 1 重映射到子会话新生成的消息 ID（HOST-NOTES §13），写完清理子会话门闩与内存缓存；父开关状态（含关闭）同步复制；普通子代理跳过；父会话零修改 |

## 安装

把本目录放到目标项目（或任意本地目录），在该项目的 `opencode.json(c)` 中引用：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./opencode-essence",
      "options": {
        "autoCompress": true,
        "compressionDelayTurns": 0,
        "compressionWaitMs": 300000,
        "compressionRetries": 1,
        "compressionHistoryMaxChars": 24000,
        "compressionHistoryMaxTurns": 20,
        "debugLog": ""
      }
    }
  ]
}
```

无需选择任何 Essence Agent（插件不注册 Agent）：加载后所有顶层主会话默认启用，中途切换 `build`/`plan` 等原生 Agent 也不断线。按会话开关：`/essence off` 关闭本会话（下一请求恢复原生上下文）、`/essence on` 重新开启、`/essence`（空参）查看当前开关状态。普通子代理会话自动跳过（不精简、不注入、历史工具不可见）。把插件放到全局配置加载一次即对所有项目生效；把本目录放进目标项目的 `.opencode/plugins/` 下作为包目录同样可自动加载（本机实测走的是上面 `plugins` 条目引用本地目录的方式）。

### 选项

| 选项 | 默认 | 说明 |
|---|---|---|
| `autoCompress` | `true` | 是否在每轮正常结束后自动维护工作记忆 |
| `compressionDelayTurns` | `0` | 延迟压缩的已关闭压缩单位数（与 DSH 一致：最近 N 个已关闭单位不压缩；待定异常尾组不占名额） |
| `compressionWaitMs` | `300000` | 新一轮首次请求前等待到期压缩提交的上限；超时后用已有记忆和问答继续，后台压缩不取消 |
| `compressionRetries` | `1` | 单次压缩的额外重试次数（输出格式不合格或历史中途变化时重试） |
| `compressionHistoryMaxChars` | `24000` | 自动压缩参考问答（及分段压缩区间外参考对话）的字符预算上限；超限时整轮丢弃最早参考轮 |
| `compressionHistoryMaxTurns` | `20` | 自动压缩参考问答（及分段压缩区间外参考对话）的轮数上限；优先保留最近完整轮次 |
| `compressionReasoningEffort` | 已移除 | 旧选项不再生效：压缩请求固定跟随会话当前模型与思考强度（variant），插件不做独立路由或档位降级。配置中残留该键会被忽略 |
| `debugLog` | 省略 | 设为文件路径时，把插件调试行追加到该文件（绝对路径更稳妥） |

## 与 DSH 版的差距 / 已知限制（当前代码）

- **压缩模式**：只有 `text` 直接输出整份记忆。DSH 默认的 `tools` 虚拟文件编辑模式需要多轮工具循环，OpenCode 的 transient generate 不跑工具；仅记 `PLAN.md` §10 备选。
- **命令确认与 `list` 目录通道**：`/essence` 与 `/essence-compact` 压缩成功的确认经合成消息（`resume:false`）在下一轮请求开始时交付并进入转录；`/essence-compact list`（及无参默认）为保证即时可见且不触发模型轮次，经抛错通道（`CommandExecutionError.message`）原样返回可复制多行目录（包在错误帧中，实测见 HOST-NOTES §12）；失败同样即时抛错。`opencode run` 一次性运行不分发斜杠命令（宿主限制），请在 TUI/客户端命令面操作（HOST-NOTES §5）。
- **输出截断不可检测**：本机 v2.7.0 实测（强制截断探针）`ctx.session.generate` 返回恒为 `{text, tokens, cost}`，宿主不暴露 finish/截断字段（HOST-NOTES §1）。被上限截断的记忆若恰以 `## Memory` 开头，格式检查无法识别，只能靠提示词控长与失败整组重试。
- **压缩请求形态**：按 `strict` → `minimal` → `append` 三档自动学习回退并持久化（`fork` 一并继承）。优先 `strict`（纯压缩系统提示、无工具）；被拒（如 OpenCode 免费模型 `Free usage limit reached`）后切到 `minimal`（多行 `<env>` 头 + 纯压缩系统提示 + 仅留空参数空描述的 `read` 工具桩，实测可通过免费网关校验且避开 27K 原版系统提示词，HOST-NOTES §14）；若 `minimal` 仍失败（或 `event.tools` 不含 `read`）再兜底 `append`（保留原系统提示并追加、保留全部工具）。
- **主动压缩交互**：无桌面 GUI（尺子/预览页已按定位砍掉）；命令行 `/essence-compact` 默认直接执行（无两步预览），支持 `list` / 无参默认目录、单轮、`2-5`、`1-3, 6-8`、`all`。
- **头部与缓存**：系统提示由 OpenCode 组装，插件不重排系统区、不处理日期/环境部件；与 DSH 版头部约定不同。（按定位明确不做，PLAN §9。）
- **子代理与 fork**：普通子代理已由门闩跳过（零污染）；fork 子会话在 `fork` 钩子内深拷贝并裁剪父状态/归档/开关，同时重映射子会话新分配的消息 ID（HOST-NOTES §13）。若父状态在极少数并发窗口尚未落盘且不在内存中，以已落盘快照为准（差异至多为进行中尾轮）；若 `before` 边界消息在父存储中找不到（如已被原生压缩移除），安全回退为空状态/归档（仅保留网关形态学习记录）以防泄露界后历史。
- **超窗保护**：依赖 OpenCode 原生自动压缩兜底（被 `compaction` 钩子接管为全量摘要）；无 DSH 版压力归档与溢出重试阶梯（按定位明确不做）。
- **命令调用面**：插件命令须经 TUI 组合器或 session.command 客户端；`opencode run "消息"` 不分发斜杠命令（宿主限制，实测见 HOST-NOTES §5）。
- **Git Bash 全权限切换**：未移植（按定位明确不做）。

## 路线图

以 `PLAN.md` 为准（新定位）：

1. **M1 架构切换（已落地，2026-12-30）**：去双 Agent 改 `/essence on|off` 开关门闩（默认顶层主会话生效、跳过普通子代理、切原生 Agent 不断线），结束状态二值化，删思考强度覆盖，命令输出改抛错/合成消息通道。本机 v2.7.0 哨兵 24/24 实测通过（HOST-NOTES §11）。
2. **M2 长会话稳健性（已落地，2026-12-30）**：压缩参考问答按轮预算裁剪（默认 `24000` 字符 / `20` 轮，可配置）、失败分类退避持久化（`shape_rejected` / `format_or_drift` / `persistent` + 新正常结束轮才放行一次重试）。
3. **M3 命令行范围主动压缩（已落地，2026-12-30）**：`/essence-compact` 支持 `list`（无参默认，抛错通道即时展示）、`2-5`、`1-3, 6-8`、`all`，直接执行，重叠旧摘要整段替换，分段保留自动记忆，提交前指纹全批校验；本机 v2.7.0 哨兵实测通过（HOST-NOTES §12）。
4. **M4 fork 继承（已落地，2026-12-30）**：`ctx.session.hook("fork")` 深拷贝并按 `through`/`before` 裁剪父状态、归档与开关，重映射子会话新分配消息 ID，跳过宿主 `<fork-notice>` 合成消息，父子互不串扰、普通子代理零污染；本机 v2.7.0 哨兵全套通过（HOST-NOTES §13）。

明确不做：桌面 GUI（压缩页/设置页/横向尺子/预设隐藏）、头部缓存重排与去日期注入、Windows Git Bash 切换、主请求压力归档、独立摘要模型路由与思考档位降级、PTC 表现、文本补丁压缩。`tools` 临时会话虚拟工具循环仅备选（PLAN §10）。

## 开发

```text
opencode-essence/
  package.json
  README.md        # 本文件：现状说明
  PLAN.md          # 里程碑计划（M1–M4）
  HOST-NOTES.md    # 本机 v2.7.0 宿主实测事实
  src/
    index.js       # 宿主胶水：开关门闩 / 工具 / 命令 / 钩子 / 事件 / 存储
    gate.js        # 纯逻辑：会话分类门闩 + /essence 参数解析
    prompts.js     # 提示词（移植自 dsh-essence/src/prompts.js）
    turns.js       # 纯逻辑：轮次切分、请求精简、压缩单位/材料/指纹
    history.js     # 纯逻辑：历史工具的列表/概览/目录/搜索渲染
  test/
    turns.test.mjs    # 轮次切分/精简/单位/延迟/指纹/状态分类/合成通知跳过
    gate.test.mjs     # 门闩分类、开关存储解析、/essence 参数解析
    history.test.mjs  # 历史工具渲染与搜索
    prompts.test.mjs  # 提示词拼装与输出截取
```

纯逻辑层无 OpenCode 依赖，`npm test` 运行全部纯逻辑测试（语法检查 + `node --test`，不依赖网络/模型/本机 OpenCode 会话；当前基线 88/88）。宿主行为用临时 OpenCode 项目加载插件实测（方法与结论见 `HOST-NOTES.md`）。
