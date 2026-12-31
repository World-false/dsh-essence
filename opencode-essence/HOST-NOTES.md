# HOST-NOTES：OpenCode v2.7.0 宿主实测事实

对象：本机 OpenCode **v2.7.0**（`GET /api/info` → `{"version":"2.7.0",...}`）。方法：临时探针插件（不注册 Agent、日志写文件）+ 私有服务器（`opencode serve`/`run --standalone`）+ HTTP API，哨兵会话，探后临时目录与探针会话已清理。结论分级：**实测** = 本轮或此前同版本直接观测；**Schema** = v2.7.0 `/openapi.json` 定义核对（本轮取自私有服务器）；**沿用** = 此前阶段已验、本轮未重测。下游选型先看「对 Essence 的含义」。

## 1. 转录生成 `ctx.session.generate`（§探针 2）

| 项 | 结论 | 级别 |
|---|---|---|
| 请求参数（HTTP 体） | 仅 `{prompt, files?, skills?}`，`additionalProperties:false`（Schema）；插件侧 `generate({sessionID, prompt})` | Schema+实测 |
| 显式指定模型 | 体内多带 `model` 字段被**静默忽略**：指定不同模型，`model.resolve(kind:"generate")` 仍解析为会话模型。无模型覆盖通道 | 实测 |
| 模型/思考强度跟随 | 默认跟随会话模型**与 variant**：会话 `#low` 时 generate 解析 `variant:"low"`；`switchModel` 切 `#high` 后随即解析 `variant:"high"`（`model.resolve` 与 generate 钩子 `event.model` 双证） | 实测 |
| 当前值读取 | 三处可读 `{providerID, id, variant}`：`Session.Info.model`（Model.Ref）、`context`/`generate` 钩子 `event.model`、`experimental.model.resolve` 钩子 `event.model`（含 `kind`） | 实测 |
| 钩子 `options` | 实测为 `{maxTokens: <模型上限>}`（按模型派生），**不含** `reasoningEffort`——variant 由宿主解析层生效、非 options 透传。插件写 `options.reasoningEffort` 会覆盖 variant 派生的努力程度 | 实测 |
| 返回形状 | 插件侧恒 `{text, tokens, cost}`（keys 实测三项）；HTTP 为 `{data:{text,tokens,cost}}`。无 `finish`/`finishReason`，输出截断不可检测 | 实测（本轮复核键集；截断不可检为沿用之强制截断探针结论） |
| 计量 | tokens/cost 计入会话总量（`cost`/`tokens` 字段） | Schema |
| 形态 | 三档学习回退（`strict` → `minimal` → `append`）：严格形态（纯压缩 system、删工具）用于常规供应商；极简形态（多行 `<env>\n  Working directory: /\n</env>\n\n` + 压缩 system、仅留空参数空描述 `read` 工具桩）可通过 OpenCode 免费网关校验且避开 27K 原版系统提示词；追加形态（原 system + 追加提示、留全部工具）作最终兜底（`generateMode` 持久化，见 §14） | 实测（2026-12-30 复核） |
| 工具/signal | 输入无 `signal`、无超时参数；generate 不跑工具循环（`tools` 模式临时会话路线的前提风险，PLAN §10） | Schema+实测 |

对 Essence 的含义：压缩请求**不传任何模型/强度参数**即自动跟随会话（含 variant）；删除 `compressionReasoningEffort` 的生效路径（M1）。读当前强度用 `Info.model.variant` 或钩子 `event.model.variant`。

## 2. 请求钩子与系统部件

实测事件形态（`context`/`generate` 同形，`compaction` 另有可写 `result`）：

```ts
{ sessionID, agent, model:{providerID,id,variant?}, system:SystemPart[], messages, tools:Record<...>, options }
```

- 钩子只改**当次出站请求**，不改存储（Schema 文档）。`options` 每次从空/派生值起步（实测含 `maxTokens`），后注册钩子可见先注册者的改动。
- `system` 实测 4 个部件（build + Gemini）：普通文本部件 + 一个大部件带 `metadata.experimental.instructions: [{key,text}]`，键实测为 `core/codemode`、`core/skill-guidance`、`core/date`、`core/environment`、`core/temp-dir`。该元数据为实验 API，键文编辑不回写部件正文（Schema）。插件现不处理头部（PLAN §9 明确不做）。
- `experimental.model.resolve`：每种请求解析前触发，`kind ∈ primary|compaction|title|generate`，可同供应商换模型（跨供应商失败）。附带实测现象：title 请求二次解析时 variant 被降至 `minimal`（宿主行为，与本插件无关，仅记录以免误判）。
- `prompt` 钩子：准入前改 `prompt.text/files/agents/skills`、`metadata`、`delivery`；改动落盘为正式用户输入，非投递边界、重试安全要求见官方文档。

## 3. 会话信息与分类（§探针 1 门闩依据）

`Session.Info`（Schema + 实测）：`id, parentID?, fork?, projectID, agent?, model?:{providerID,id,variant?}, cost, tokens, outcome?, time, title?, metadata?, permissions?, revert?, location`。

实测分类判别（M1 门闩核心）：

| 会话类型 | `parentID` | `fork` | 处置 |
|---|---|---|---|
| 顶层主会话 | 缺席 | 缺席 | 默认生效 |
| 普通子代理（API 建子会话实测，agent=build） | **存在**（指父） | 缺席 | 跳过 Essence |
| fork 子会话 | **缺席** | `{sessionID: 父会话ID, boundary}` 在 | 按顶层处理 + M4 继承 |

即判别式：`Info.parentID && !Info.fork` → 子代理跳过；其余按顶层。注意 fork 子会话出现在 `parentID` 逻辑之外，不要用「有 parentID」单独判跳过。

附带：创建子会话（Schema）——`POST /api/session {parentID, agent?, model?, title?}`，子会话每次跑完以 `<background-result kind="subagent">` 合成消息回送父会话；`session.created` 事件数据含 `parentID/agent/model`。

## 4. 策略提示词注入通道（§探针 1）

两条通道均实测于 build↔plan 切换场景：

**A. `context` 钩子推送（选定主路径）**：门闩通过时 `event.system.push({type:'text', text})`。实测：toggle 开 → build、plan 两轮均推送；toggle 关 → 下一请求不推送（无持久残留，天然干净移除）；子代理会话因无开关记录/分类跳过不推送。代价：每请求需门闩判定——`session.get` 分类结果应缓存（toggle、fork 时失效），`agent` 名本身不参与门闩，故切 Agent 不断线。

**B. `instructions.entry` 条目**：`put/list/remove({sessionID,key,value})`，宿主持久化，进 fork 快照（§6）。实测：开/关后 `list` 可见/消失，切 Agent 后条目仍在；事件 `session.instructions.updated {sessionID, delta, text?}`。但**条目正文不出现在 `context` 钩子的 `system` 部件中**（`sysHasPolicy` 实测 false——宿主在钩子之后注入 `<context key=...>` 块）。对 generate/title 等其他请求 kind 是否注入未测；位置与格式不可控。

结论：用 A。B 仅作备选记录（其「宿主托管、天然跨 Agent」优点抵不过不可见/不可控）。

## 5. 插件命令：传参、分发与输出（§探针 4）

注册：`ctx.command.transform(editor.add({name, description, execute}))`，无参数 schema。调用：`POST /api/session/{id}/command {name, text, files?, agents?, skills?, delivery?}`（Schema；SDK `ctx.session.command` 同形）。

| 事项 | 实测结论 |
|---|---|
| 参数 | executor 入参 `{sessionID, prompt, delivery}`，`prompt.text` = 命令名后**原始参数串**（如 `"on"`、`"2-5"`），`delivery: "steer"\|"queue"`。解析（区间/开关字）全由插件自理 |
| 分发面 | TUI 组合器与 session.command API/SDK 客户端分发。【实测】`opencode run "消息"` **不分发**斜杠命令——插件命令与 Markdown 模板命令皆然，前导 `/xxx` 被当普通用户提示 admitted |
| 成功返回 | executor 的 `return {content}` 被丢弃（API 响应 204 空体；`CommandDefinition.execute` 签名为 `Promise<void>`）。现 `essence-compact` 的 content 返回属无效路径，M1 须改 |
| 失败抛错 | throw → `CommandExecutionError {command, message}`（HTTP 500），调用方可见消息。唯一即时文本通道，但错误帧 |
| 合成消息通知 | `ctx.session.synthetic({text, description?, resume?, delivery?})`：`resume:false` 时进 inbox 暂存（实测：消息列表未落、inbox 可见），下一轮执行时交付为 `{type:"synthetic", text, description}` 存储消息（实测），`description` 为转录短标签（Schema）。`resume:true`（默认）立即启动一轮，模型以用户输入读之（回复措辞不保证逐字）。合成消息亦是子代理结果回送通道（`metadata.source:"subagent"` 实测） |
| 用户提示 | `ctx.session.prompt` = 真实用户轮：模型回复可见，但建轮、耗模型调用、污染 Essence 轮次切分。避免作通知渠道 |
| 条目 | `instructions.entry` 只进模型上下文（§4），非转录文本 |
| console | `console.log/error` 只去**服务端进程日志**（实测落 serve stdout）；`run --print-logs` 可见。非用户面输出 |
| 表单/推送 | `session.form.*`（交互表单）、`experimental.push.*`（手机通知）为文档通道，非一次性文本展示，不采用 |

对 Essence 的含义（PLAN M1/M3）：失败→throw 给消息；确认/状态→synthetic(`resume:false`)；`list` 类多行目录的即时展示通道在 M3 实现前以小型探针定夺（候选见 PLAN §6），不得沿用 return。

附带环境坑（探针方法）：Git Bash 下以 `"/xxx ..."` 为参数调原生 exe 会触发 MSYS 路径转换（实测文本被改写为 `D:/Program Files/Git/xxx ...`）；脚本里调 `opencode run "/cmd"` 须 `MSYS_NO_PATHCONV=1`。

## 6. fork 分叉（§探针 3）

| 事项 | 结论 | 级别 |
|---|---|---|
| 触发 | `POST /api/session/{id}/fork {before: messageID \| null}`（Schema；TUI/桌面按钮、`opencode run --fork` 同路）。插件 `ctx.session` **无 fork 方法**（实测 keys 无 fork，`typeof ctx.session.fork === 'undefined'`） | Schema+实测 |
| 钩子 | `ctx.session.hook("fork")` 于复制完成后、fork 调用返回前触发；载荷**仅** `{sessionID: 新会话}` 一键（实测）。父会话与分叉点须从子会话 `Info.fork` 读 | 实测 |
| 事件 | `session.forked` 数据：`{sessionID: 新, parentID: 父, boundary, instructions:{key:hash}, instructionEntries: 快照}`（Schema；实测前段一致） | Schema+实测 |
| boundary | `before:null` → `{type:"through", messageID: 父最后一条消息}`（全量复制；实测）；`before:M` → `{type:"before", messageID:M}`（复制 M 之前历史；实测以首轮用户消息为界成功） | 实测 |
| 子会话 Info | `fork{sessionID:父, boundary}` 在、`parentID` 缺席；`agent`、含 variant 的 `model` 按分叉时刻复制；`title` 带 `(fork #N)` 后缀；成本/token 清零 | 实测 |
| 条目继承 | 宿主复制 instruction entries（实测子会话 `list entries` 含父条目）；对应事件快照字段在案 | 实测 |
| 插件存储 | **不复制**：子会话 `ctx.storage` 为空（实测 enabled 键 null）。M4 状态复制须在 fork 钩子内自理（以父已落盘 state/archive 为准深拷贝裁剪） | 实测 |
| 历史复制 | 子会话首请求快照含复制历史（实测 provider 消息数 38）；父会话不被修改 | 实测 |

## 7. 事件与订阅

插件可订阅服务端事件流（不含 `server.connected`），事件带 `location`，跨 location 须过滤（现实现按 `ctx.location.directory` 滤）。与 Essence 相关、已 Schema/实测确认的类型：

`session.created`（含 parentID/agent/model）、`session.agent.selected` / `session.model.selected`（`{sessionID, agent|model, previous?}`）、`session.execution.started|succeeded|failed|interrupted`、`session.forked`（§6)、`session.instructions.updated`（§4)、`session.inbox.enqueued|delivered|cancelled`、`session.synthetic`、`session.idle`、`session.compaction.*`。已在现实现使用的 `session.execution.*` 口径不变；M1 缓存刷新订阅 `agent.selected`/`model.selected`。

## 8. 存储

- `ctx.storage` 按插件隔离、跨进程持久（实测：standalone 多个进程接续同一会话，toggle 与条目状态保持）。现键设计：`essence:v1:<sessionID>:state` / `:archive` / `:switch`（M1 开关状态）。fork 不自动复制（§6），普通子会话不共享父键。

## 9. 存储消息形态（`GET /api/session/{id}/message`，实测）

列表顺序实测**新→旧**（取首轮须尾取）。类型实测：`user{text}`、`assistant{agent, model, finish...}`、`idle{outcome: succeeded|failed|interrupted}`、`synthetic{text, description?, metadata?}`、`system`、`agent-switched{agent, previous}`、`model-switched{model, previous}`（Schema 后两型）；`compaction` 家族见 Schema。现实现 `segmentStoredTurns` 对 `idle.outcome` 与 assistant `finish:"stop"` 的判定沿用，M1 起收敛为二值状态（`completed` / `abnormal`，`succeeded`→completed 其余→abnormal）。

## 10. 宿主限制清单（对 Essence 有实际影响）

1. `generate` 无截断信号：被上限截断的输出若恰以 `## Memory` 开头不可识别（只能靠格式检查与提示词控长）。
2. 严格生成形态在部分免费网关被拒（`Free usage limit reached`）→ 追加形态学习回退（现实现）。
3. `opencode run "…"` 不分发斜杠命令（插件/Markdown 皆然）→ 命令面以 TUI/API 为准（§5）。
4. 命令 executor 返回值丢弃 → 通知走 throw/synthetic（§5）。
5. fork 钩子信息极简、插件无 fork 调用 → 复制逻辑全在钩子内读 Info 自理（§6）。
6. `instructions` 实验元数据键可能变动（§2）→ 不依赖其做头部处理（且产品已定不做）。

## 11. Essence 合成通知与轮次切分（M1 哨兵实测，2026-12-30）

方法：临时项目加载已改插件（本地副本）+ 私有 `opencode serve`（v2.7.0）+ HTTP API 哨兵脚本，24 项断言全过（切 Agent 不断线、开关下轮生效、子代理零污染、失败抛错通道、compact 成功通道）。会话与临时目录用后清理。

| 事项 | 实测结论 |
|---|---|
| `synthetic({resume:false})` 入队形态 | 进 inbox：`{type:"synthetic", payload:{text, description}}`（GET inbox 实测）。`description` 为短标签（如 `Essence`） |
| 交付后存储形态 | 下一轮执行时交付，存储为 `{type:"synthetic", text, description}` —— **不是 `user` 类型**（GET message 实测；与子代理结果回送同型）。`segmentStoredTurns` 只认 `type:"user"` 起轮，天然不污染轮次编号 |
| 轮次编号不被污染（核心结论 c) | 一次会话内 3 条合成通知（关闭确认/开启确认/压缩确认）交付后：真实用户提示计数仍为 6（PING1–6）；随后 `read_chat_turn({mode:"list"})` 首行报「共 7 轮」（6 轮历史 + 当前轮），无额外占号；插件 `evaluate statuses` 日志轮号连续 1..7 |
| provider 快照侧防御 | 插件另有前缀识别（`[Essence 通知]`）：provider 层若把合成消息呈现为 user 角色文本，`segmentProviderTurns` 不为其起轮、`observe` 不为其分配轮号、`providerTurnRecord` 不入归档，精简时原样透传。单测覆盖（turns.test.mjs 合成通知组）；哨兵轮号结果与该防御一致 |
| 命令失败通道复核 | `/essence bogus` → HTTP 500 `CommandExecutionError{command:"essence", message:"…用法…"}`；`essence-compact` 空历史/未开启/子代理三态均 500 且消息可读（`message` 字段给调用方） |
| 切 Agent 不断线复核 | `POST /api/session/{id}/agent` 切 `build→plan→build` 三轮，插件调试日志 `context slim … policy=pushed` 三轮均在（agent=build/plan/build），消息数 4->3、7->5 显示精简在 plan 下同样生效 |
| 开关下轮生效复核 | `/essence off` 后紧下一轮无 `context slim` 新行（计数不变）；`/essence on` 后下一轮恢复。空参 `/essence` 的状态确认同样经 inbox 合成消息 queued |
| 子代理零污染复核 | API 建 `parentID` 子会话对话一轮：无任何 `context slim` 日志（门闩在 `loadRuntime` 之前返回），`/essence-compact` 对子会话抛错提示子代理不启用 |

附带观察（既有行为，非 M1 引入，未处理）：主会话在子代理完成后收到子代理结果唤醒执行时，插件观察到多出一个无真实用户提问的轮次并标 `abnormal`（日志尾轮 8）。与 Essence 合成通知无关；其来源形态待后续里程碑如有需要再查。

## 12. `/essence-compact list` 展示通道与 M2/M3 哨兵实测（2026-12-30）

### `list` 多行目录展示通道决策（OpenCode v2.7.0 实测）

`POST /api/session/{sessionID}/command` 的 OpenAPI 响应仅定义 `204 <No Content>`（成功丢弃返回值）与 `500 CommandExecutionError`（失败返回错误对象）。对三个候选通道做临时探针实测（临时目录已清理）：

| 候选通道 | 实测行为 | 结论 |
|---|---|---|
| `throw new Error(multiline)` | 立即返回 HTTP 500 `CommandExecutionError`，`message` 原样保留多行 `\n` 文本；不建用户轮、不耗模型调用、不进 inbox | **选定用于 `/essence-compact list`（含无参默认）**：唯一能即时把可复制的多行目录直接呈给调用方/TUI 的通道（代价是包在错误帧中） |
| `ctx.session.synthetic({ resume:false })` | HTTP 204，仅入 inbox；在下一轮执行前 `GET /message` 为空，用户当场看不到目录 | 保留用于 `/essence` 开关与 `/essence-compact` 压缩**成功确认**，不用于 `list` |
| Markdown 模板命令（`.opencode/commands/*.md`） | 实际写入 `type:"user"` 消息并触发一轮模型调用，污染 Essence 轮次编号与 token 成本 | **排除** |

### M2/M3 哨兵冒烟实测（临时项目 + 私有 `opencode serve` v2.7.0）

配置 `compressionHistoryMaxChars: 350`、`compressionHistoryMaxTurns: 2`、`compressionDelayTurns: 0`，使用默认会话模型（`opencode/muse-ember-1.1-free`）跑 9 轮会话，脚本断言全过（`SENTINEL_ALL_OK`，会话与临时目录已清理）：

- **参考问答按轮裁剪**：日志显示超预算时按整轮舍去最早轮、只保留最近完整轮（如第 3 轮 `kept=1/2 dropped=[1] chars=240/482`、第 7 轮 `kept=1/6 dropped=[1,2,3,4,5] chars=240/1450`）；分段压缩区间外背景同样裁剪（`target=2-5 kept=1/3 dropped=[1,6] chars=213/697`）。
- **形态拒绝学习回退**：免费模型首调严格形态触发 `shape_rejected`，自动回退追加形态并持久化 `generateMode:"append"` 与 `lastShapeRejection`。
- **目录与非法参数**：无参 `/essence-compact` 默认按 `list` 即时返回多行目录（含摘要/记忆覆盖列）；`5-2`、`1-4, 3-6`、`2-2, 2-2`、`1-99` 均抛错并附当前总轮数与用法。
- **分段原位替换与记忆保留**：`/essence-compact 2-5` 后仅 2–5 轮标 `摘要:有(2-5)`，自动记忆保持 `记忆:是`；`/essence-compact 1-3, 6-7` 后旧 `2-5` 整段移除无交叠（1–3 为 `1-3`、4–5 为 `无`、6–7 为 `6-7`），`记忆:是` 仍保留。
- **原文回查与后续推进**：压缩后调用 `read_chat_turn({turn:2})` 准确取回 `MARKER_T2_OK`；第 8 轮自动压缩仅将未摘要的 4–5 轮作为参考对话（日志 `kept=1/2 dropped=[4]`）；`/essence-compact all` 后合并为 `1-9` 单段摘要且重置记忆（`记忆:否`）。
- **附带观察（既有现象，重试兜底）**：在默认模型下，回合结束事件偶发早于归档更新触发第一次压缩，出现 `category=format_or_drift`（`history changed during compression`），随后第 2 次重试正常提交；本次未改动事件触发时机。

## 13. fork 分叉边界、消息 ID 重映射与 `<fork-notice>`（M4 哨兵实测，2026-12-30）

方法：临时项目加载已改插件 + 探测插件（仅观测 `fork`/`context` 钩子）+ 私有 `opencode serve`（v2.7.0），模型 `google/gemini-3.1-flash-lite`（当轮 `opencode/*` 免费模型触发额度上限），脚本全套断言通过（`SENTINEL_M4_ALL_OK`，会话与临时目录已清理）。

| 事项 | 实测结论 |
|---|---|
| `ctx.session.context()` 顺序 | 与 `GET /api/session/{id}/message`（新→旧）**相反**，`ctx.session.context({ sessionID })` 实测返回**旧→新（chronological asc）**顺序（`matchesAsc:true`、`matchesDesc:false`），可直接正向切分与查找 `before` 边界 |
| fork 子会话消息 ID 变更（关键发现） | 宿主复制消息到 fork 子会话时**为每条消息生成新 ID**（如父 `msg_2c3c...` → 子 `msg_2c3c..._4` / `_19` / `_32` / `_44`），顺序与正文 1 对 1 保持不变。若不重映射 `turnByUserId`，子会话首轮会把复制的 1–4 轮重新编成 5–8 轮、丢失摘要命中并重复压缩。修复：`fork` 钩子内并行读取父/子 `ctx.session.context()`，校验条数与正文一致后 1 对 1 重映射为子消息 ID |
| 宿主 `<fork-notice>` 合成消息（关键发现） | fork 子会话出站 provider 请求中，宿主在复制历史末尾与新提问之间注入一条 `role:"user"` 合成消息（`id:"msg_fork_notice_<childSessionID>"`，正文 `<fork-notice>\n...`），它**不在** `ctx.session.context()` 存储列表中。若不跳过，会被 `segmentProviderTurns` 误当成独立用户轮次并留 `open` 状态。修复：识别该 ID 前缀与文本前缀，在切分/归档/状态精炼中跳过并原样透传 |
| `through` 全量 fork 复核 | fork 后未发消息前 `/essence-compact list` 即显示继承的 4 轮、摘要 `1-2` 与记忆 `是`；首轮出站请求实测 `hasSummary:true`、`hasMemory:true`、标签 `[第 3 轮]`/`[第 4 轮]`（未重编）、`<fork-notice>` 原样透传；工具回查成功取回父第 1 轮 `MARKER_P1_ALPHA`；子新提问连续续接为第 5 轮，父无变化 |
| `before` 裁剪 fork 复核 | 在第 4 轮用户消息前 fork：保留 1–3 轮与界内摘要 `1-2`，排除第 4 轮与越界记忆（`memory=none coversThrough=0`），`nextTurn=4`；发新提问时仅对第 3 轮重新压缩生成 `memory=3`（不含父第 4 轮内容）并续接为第 4 轮。在第 2 轮前 fork：仅保留第 1 轮，跨界摘要 `1-2` 整段丢弃、记忆清空、`nextTurn=2` |
| 开关继承与普通子代理复核 | 父 `/essence off` 后再 fork：日志确认 `switchCopied=true`，子会话 `/essence-compact` 报未开启且出站请求无 Essence 策略/记忆/摘要/精简日志；父续聊第 5 轮（`MARKER_P_AFTER`）与各子会话完全隔离。API 建 `parentID` 普通子代理：无 `fork inherited` 与 `context slim` 日志，命令被拒为子代理，出站请求零污染 |

## 14. 全局多目录事件广播、`generate` 请求体与存储工具块结构（实机 Bug 复核，2026-12-30）

方法：私有 `opencode serve`（v2.7.0）同时激活 `dirA`（传小写盘符 + 正斜杠 + Windows 8.3 短路径 `f:/DEV-CA~1/temp/.../dirA`）与 `dirB` 两个目录，挂载探针/间谍插件与已修复的 `opencode-essence`（模型 `google/gemini-3.1-flash-lite`），结合本机 `opencode.db` / `opencode.log` 核验。临时会话与目录用后清理。

| 事项 | 实测结论 |
|---|---|
| `ctx.location` 与 `Session.Info.location` 路径格式（Windows） | `ctx.location` 实测 `{ directory: "f:\\DEV-CA~1\\temp\\...\\dirA", project: { id, directory: "F:\\dev-cache\\temp\\...\\dirA", canonical: "F:\\dev-cache\\temp\\...\\dirA" } }`；`ctx.session.get()` 返回 `info.location.directory`（无顶层 `info.directory`）；`session_v2.directory` 存正斜杠且保留 8.3 短路径。修复：目录比较优先 `fs.realpathSync.native`（不存在或失败回退 `path.resolve`），统一分隔符、去尾斜杠（根目录保留）、Windows 忽略大小写 |
| `session.execution.*` 缺 `event.location`（关键发现） | 实测 `session.execution.started` 与 `session.execution.succeeded` 的事件键仅为 `["id","created","type","durable","data"]`，**不含 `location` 字段**（`event.location === undefined`）。同一毫秒内 `dirA` 与 `dirB` 两个实例都会收到同一会话的 `session.execution.succeeded`。原 `event.location?.directory && ctx.location?.directory && !==` 在任一侧缺席时放行，导致多目录并发重复压缩。修复：结合 `info.location?.directory` 做归属校验，无法确认归属时直接跳过 |
| `generate` 钩子 `event.messages` 形态 | `ctx.session.generate({ sessionID, prompt })` 触发 `generate` 钩子时，`event.messages` 末尾消息实测为 `{ role: "user", content: [{ type: "text", text: <传入的原始 prompt 字符串> }] }`（无前缀、无包装，逐字一致）；`options` 为 `{ maxTokens: <模型上限> }`，`keys` 为 `["sessionID","model","system","messages","options","agent","tools"]`。修复：在途令牌记录原始 `prompt`，仅当末尾 `user` 消息正文精确命中时消费该令牌；非 Essence 请求（如标题生成或其他插件的 `generate`）原样放行、绝不 `shift()` |
| `ctx.session.context()` 存储消息与工具块结构 | 用户消息：`{ id, type: "user", text, files? }`；助手消息：`{ id, type: "assistant", content: Block[], finish? }`，其中工具块为 `{ type: "tool", id, name, executed?, state: { status: "completed", input, content: [{ type: "text"|"file", ... }], metadata? } }` 或错误态 `state: { status: "error", input, error: { type, message } }`。与 provider 侧 `tool-call` / `tool-result`（`result: { type: "text", value }`）经 `storedTurnRecord` 转换后数据结构与 `turnRecordDigest` 完全一致。`refineStatuses()` 同步已结束轮次到 `archive` 并刷新 `turnDigests`，消除轮末归档缺回复与下轮 `HISTORY_CHANGED` |
| 双目录冒烟复核 | 同一 `opencode serve` 同时激活 `dirB`（`F:\DEV-CA~1\...\dirB`）与 `dirA`（`f:\DEV-CA~1\...\dirA`），间谍插件确认两实例同毫秒均收到 `dirA` 会话的 `session.execution.succeeded`（`eventDir: null`）。实测结果：全局插件实例化 2 份；`dirB` 与 `dirA` 第 1 轮均只发 1 次生成请求；自动标题生成（`sentinel.txt string reader`）成功且未抢令牌；`dirA` 第 1 轮归档已含助手回复 `SMOKE_SENTINEL_XYZ789` 与 `read` 工具调用结果，`coversThroughTurn=1`、`lastError=null`；第 2 轮后总生成请求数 2，第 1 轮 `turnDigests[1]` 前后完全一致（无 `HISTORY_CHANGED`），`coversThroughTurn=2`、`lastError=null`，服务端零错误（`SMOKE_ALL_PASS`） |
| `ctx.session.generate` 默认附带整份会话历史（关键抓包发现） | OpenCode v2.7.0 执行 `ctx.session.generate({ sessionID, prompt })` 时，默认会把**整个会话的全部原始未精简历史**（含助手回复与工具调用/结果块）装入 `event.messages`，再把 `prompt` 追加为末尾 `user` 消息。若插件只改 `event.system` / `event.tools` 而不裁剪 `event.messages`，每次自动/主动压缩都会重复发送全量原始历史（令 M2 预算裁剪失效，且严格形态删工具定义后易残留孤立工具块）。修复：命中 Essence 令牌后将 `event.messages` 裁剪为仅保留最后 1 条 `user` prompt 消息。**抓包与免费网关复核（2026-12-30）**：① 本地 mock HTTP（`mockprov/mock-model`，含第 1 轮 `read` 工具调用+结果与第 3 轮强拒严格形态触发 `append` 回退）抓包确认第 1/2/3 轮共 4 次压缩出站请求（3 次 `strict`、`toolCount=0` + 1 次 `append`、`toolCount=11`）的 `messages` 角色均严格为 `["system","user"]`（`nonSystemCount=1`，`WIRE_CAPTURE_ALL_PASS`）；② 实测 `opencode/muse-ember-1.1-free`（`variant: "minimal"`）在只保留末尾 1 条 `user` 消息时，严格形态按预期触发 `shape_rejected`（`Free usage limit reached`），旧版 `append` 回退一次成功（`coversThroughTurn=1`、`generateMode="append"`、`lastError=null`） |
| 三档生成形态 `strict` → `minimal` → `append`（免费网关复核，2026-12-30） | 单行 `<env>Working directory: /</env>` 会被免费网关拒收；**多行** `<env>\n  Working directory: /\n</env>\n\n` + 纯 Essence 压缩提示词，并把 `event.tools` 精简为仅保留空 `description` 与空 `input: { type: "object", properties: {} }` 的 `read` 工具桩（若原本不含 `read` 则清空工具、遇拒自动兜底到 `append`），可通过免费网关校验并去掉原版 27K 系统提示词干扰。**实测 `opencode/muse-ember-1.1-free`（`variant: "minimal"`）**：① 自动压缩从 `strict` 触发 `shape_rejected` 后回退 `minimal` 一次成功并持久化 `generateMode="minimal"`（未落到 `append`，`coversThroughTurn=1`、`lastError=null`、`memory` 精确保留标记 `MIN_MODE_ALPHA_77`）；② 随后 `/essence-compact 1` 直接复用 `minimal` 形态成功（HTTP 204、`summariesCount=1`、摘要含 `MIN_MODE_ALPHA_77`、`lastError=null`、耗时 989ms、新增输入仅 `896` tokens 含 `372` 缓存读；全程无 `trying append fallback` 日志，`LIVE_MINIMAL_PASS`） |

## 15. 宿主回退（Revert）、原生压缩检查点与子代理回送形态（v2.7.0 实测，2026-12-30）

方法：私有隔离 `opencode serve`（v2.7.0）+ 本地 mock OpenAI 兼容服务端 + 临时探针插件（`/openapi.json` 核对 + 3 轮会话回退/取消/提交、原生压缩成功/失败、`parentID` 子代理唤醒），探后会话与临时目录均已清理。

| 事项 | 实测结论 |
|---|---|
| 回退 HTTP 接口与 `Session.Info.revert` | `POST /api/session/{id}/revert/stage`（体 `{messageID, files?: boolean\|null}`，返回 `{data: Session.Revert}`）、`DELETE /api/session/{id}/revert`（204，取消回退）、`POST /api/session/{id}/revert/commit`（204，提交回退）。`Session.Revert` 为 `{messageID, partID?, snapshot?, files?}` |
| 暂存 / 取消 / 提交行为 | `stage` 后 `info.revert` 为 `{messageID, files:[]}`，但 `ctx.session.context()` 与 `GET /message` **仍保留全部消息**（不物理删除，仅靠 `info.revert` 标记边界）；`DELETE /revert` 移除 `info.revert` 属性、完整恢复；`stage` 后发新用户消息时，宿主**先自动提交**（物理删除 `>= revert.messageID` 的消息、清空 `info.revert`、触发 `session.revert.committed`），再以新时间戳生成新 `msg_<hex>` 并调用 `context` 钩子；显式 `POST /revert/commit` 同样物理删除 `>= messageID` 的消息 |
| 回退事件与 `location` 缺席 | 事件类型：`session.revert.staged`（`{sessionID, revert}`）、`session.revert.cleared`（`{sessionID}`）、`session.revert.committed`（`{sessionID, to}`）。**关键坑**：显式 `POST /revert/commit` 触发的 `session.revert.committed` 实测**不含 `location` 字段**（`location: null`），须按会话目录缓存核对归属 |
| 原生压缩对比（防误判回退） | `POST /api/session/{id}/compact` 须传空对象 `{}`（否则 400）。成功后 `ctx.session.context()` 从**头部截断**，首条为 `{type:"compaction", status:"completed", reason, summary}`（而 `GET /message` 仍保留全部早期消息）；出站 `event.messages[0]` 为 `role:"user"` 且正文以 `<conversation-checkpoint>` 开头（带 `metadata.keepID` / `recent`）。失败时 `status:"failed"` 且不截断。与回退（尾部物理删除、无 `compaction(completed)`、无 `<conversation-checkpoint>`）严格可区分 |
| 子代理完成回送形态 | 子会话结束时，宿主向父会话投递 `session.inbox.enqueued`（`item.type:"synthetic"`，`event.location` 亦为 `null`）；存储（`ctx.session.context()` 与 `GET /message`）为 `{type:"synthetic", description, text, metadata:{source:"subagent", childID, agent:"subagent", state}}`；出站 `context` 钩子映射为 `role:"user"`、同 `id`、同 `metadata`，正文为 `<background-result kind="subagent" sessionID="..." state="completed" description="...">\n...\n</background-result>` |
| Essence 处置与冒烟复核 | 已将 `<background-result ... kind="subagent">` 与 `<conversation-checkpoint>` 纳入非用户轮识别；精简时保留旧轮末尾未回复的 `<background-result>`、丢弃已有后续助手回复且被覆盖的 `<background-result>`；接入回退暂存保护、提交/自愈回滚与 `reconcileStaleDigests` 指纹校验。`npm test` 99/99 通过，私有 `opencode serve` 冒烟 `ALL_SMOKE_PASS`（含暂存/unrevert 无损、回退 2–3 后发新第 2 轮无泄漏且 `read_chat_turn(3)` 不存在、子代理唤醒无幻影轮且后续跟进编为第 2 轮并自动精简已答回送、指纹变更自动重压） |

## 16. 出站 `tool-result` 报错与多块返回结构（实机回归复核，2026-12-30）

方法：只读排查会话 `ses_d39b4d223ffedW21pvy4X13Vv7`（第 6 轮含超时报错 `glob` 与退出码 1 的双文本块 `shell`）+ 私有 `opencode serve`（v2.7.0）+ 本地 mock + 探针插件实抓 `context` 钩子 `event.messages` 与 `ctx.session.context()` 对比（探后清理临时目录与测试会话）。

| 场景 | 出站 `context` 钩子 `block.result` | 存储 `ctx.session.context()` `block.state` |
|---|---|---|
| 工具报错（如 `read` 不存在、`glob` 超时、工具抛错） | `{ type: "error", value: { error: { type: "tool.execution"\|"unknown", message: "..." }, content: [] } }` | `{ status: "error", input, error: { type, message } }` |
| 多块文本返回（如 `shell` 非零退出带 `Exit code: 1`、返回多段 `content`） | `{ type: "content", value: [{ type: "text", text: "..." }, { type: "text", text: "Exit code: 1" }] }` | `{ status: "completed", input, content: [{ type: "text", text: "..." }, { type: "text", text: "Exit code: 1" }], metadata }` |

根因：原 `resultTextOf()` 仅在 `typeof result.value === 'string'` 时解包，遇到报错对象 `value.error.message` 或多块数组 `value: [...]` 会退化为 `JSON.stringify(result)`，导致 `observe()` 与 `refineStatuses()` 每请求互覆第 6 轮归档并反复触发 `reconcileStaleDigests()` 清零记忆与 `coversThroughTurn`、重压至 N-2。修复：在 `resultTextOf()` 中显式解包这两种形态并与 `storedTurnRecord` 共用 `errorTextOf()`，`turnMessagesSignature` 升至 `v2`；同时在 `observe()` 中对已关闭（`turnStatus[turn]` 已确定）且仅工具结果格式差异（`isToolFormatOnlyDiff`）的归档轮次拒绝覆写，保留新增子代理回送/文本/工具调用等真实结构变化的检测。

## 17. `read` 图片/二进制 `file` 块双路径结构（实机回归复核，2026-12-30）

方法：只读排查会话 `ses_d3982e609fferKCoJoN1vxssGK`（第 8 轮 `read` `desktop.png` 144KB 与 `intro.gif` 3.5MB）+ 临时隔离 `opencode serve`（v2.7.0）+ 本地 mock + 探针插件实抓 1×1 PNG 在 `context` 钩子与 `ctx.session.context()` 的返回形态（探后已清理临时目录与测试会话）。

| 路径 | 实测 `read` 图片返回结构 |
|---|---|
| 出站 `context` 钩子 `block.result` | `{ type: "content", value: [{ type: "text", text: "Image read successfully: <path> [<mime>]" }, { type: "file", uri: "data:<mime>;base64,...", mime: "<mime>", name: "<path>" }] }` |
| 存储 `ctx.session.context()` `block.state.content` | `[{ type: "text", text: "Image read successfully: <path> [<mime>]" }, { type: "file", uri: "data:<mime>;base64,...", mime: "<mime>", name: "<path>" }]`（与出站逐字段、逐字完全一致） |

根因与修复：原 `resultTextOf()` 对 `file` 块落入 `JSON.stringify()` 兜底，把 `intro.gif` 展开为 4,689,887 字符写入归档（总归档 5.3MB）并送入压缩请求，触发 `The input (3240455 tokens) exceeds the model's context window of 1048570 tokens`；同时 `generateWithPurpose()` 把超窗错误误标为 `shape_rejected` 回退 `append` 并重试，阻塞下一轮。现将 `file`/`image`/`media` 块与含 `data:...;base64,...` 的对象/内联兜底串统一替换为 `[<kind>: <mime>, base64 omitted (<N> chars)]`（因双路径 `uri` 逐字一致，保留长度），`turnMessagesSignature` 升至 `v3`；超窗错误由 `isContextOverflowError()` 识别并在 `generateWithPurpose()` 立即抛出、在 `evaluate()` 跳出重试。
