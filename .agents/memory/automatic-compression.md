---
name: automatic-compression
description: "压缩单位分组、会话延迟与失败退避。排查异常轮保留、新会话默认值、多轮延迟、首次请求等待、分段后漏压、超窗或反复重试时读。"
metadata:
  type: project
  updated: 2027-01-01
---

# 压缩单位、会话延迟与失败退避

自动压缩按**压缩单位**串行处理。从上次正常结束之后到下一次正常结束为止的有效轮次算一个单位。相邻的正常轮各自成组。新轮只有正常结束才关闭单位并触发调度。每次处理最早到期且仍有未覆盖材料的单位，不能越过失败组写入后续记忆。一个单位可能分批、重试，模型请求次数可多于一次。

## 压缩单位与延迟计数（2026-12-23）

- 只有 `turn/end` 的 `completed` 算正常结束；`error`、`aborted`（含用户停止、关闭/父任务/钩子）、`max-tokens`、`blocked`、`interrupted`、`forked` 和未知状态都算非正常结束。空/纯撤回轮仍由 `keepRound` 忽略，不进入单位也不消耗延迟名额。
- 末尾连续非正常轮次组成待定尾组。即使延迟为 0，尾组本身也不入队、不产生等待、失败提示或重试。更早到期的单位仍可能需要等待。下次正常结束时，尾组与该正常轮一起成组，再按延迟决定何时压缩。
- 重启恢复时 DSH 在首次写入打开会话时补记 `interrupted` 结束事件与未完成工具结果；这类事件不是实时广播，Essence 在挂载/发送前重读有效历史。分叉种子补记 `forked`。两者都按非正常结束处理，不需要也不应凭空补事件。
- 压缩材料用 `buildCompressionMaterial` 按原生轮次分别输出 `## Turn N` 与 `Status:`，组内已主动压缩的轮次跳过，其余轮次一起送入；历史参考只取该组之前的内容，避免同组材料重复。多批成功后才提交整组记忆，记忆锚点是组结束轮。
- 主请求里的补充记忆紧跟其覆盖的最后一轮，排在更晚的未覆盖、延迟或待定轮次之前，降低把旧状态当作最新进展的风险。
- 组内逐轮判断主动摘要覆盖范围。只覆盖正常结束轮时，仍需压缩前面的异常轮。只覆盖前面的成员时，也要压缩其余轮次。自动记录用 `startTurn/endTurn` 标明本次区间。压缩页当前记忆显示累计「更新至第 N 轮」，多轮时另标「本次合并第 2～4 轮」。历史记录显示本次区间。
- **区分失败前已有的覆盖与失败后新增的覆盖。** 若组尾早已被主动压缩，剩余材料压缩失败，运行中校验、冷重启恢复和失败提醒都要按整个单位判断。剩余材料没变就保留失败提醒、退避和 `retry.exhausted`，不能因组尾已覆盖而清除。
- 失败后，若主动压缩新覆盖了组内部分成员，清除过时的重试计划，按剩余材料补压。整组都覆盖后清除提醒与重试，不再补压。

## 会话延迟设置与分段覆盖

- 用户要求每个会话固定自己的延迟轮数，方便并行试用不同策略。两种 Slim 共用新会话默认值，允许填写 `0–100` 的整数（`MAX_COMPRESSION_DELAY_TURNS = 100`，`0` 表示单位正常结束后即可压缩；旧磁盘设置或会话若存有 `> 100` 合法整数，加载时封顶为 `100` 而非重置为 `0`）。旧版 `2acde67` 的动态切换行为已取消。改设置不能触发已有会话补压或取消任务。
- `session/created` 先记下默认值，首次挂载 Slim 时保存到会话状态 `compressionDelayTurns`，重开优先用已保存值。旧版无此字段时按首次挂载时取得的默认值初始化。分叉可继承有效记忆，延迟轮数按新会话处理。
- 延迟 N 只数最近 N 个已正常结束的单位，待定尾组不占名额。延迟组和待定组中未被替换的有效轮次通常保留原生工具调用、结果、进度和部分回复，未完成状态单列。
- 保留范围有例外。主动 `/compact` 可以选中有效的异常结束轮。压力归档也可能把待定轮换成归档提示和回查入口，不妨碍后续按有效历史合组。若输入过大导致首条助手消息出现前就超窗失败，后续请求用短提示代替这段输入。详见 [[context-pressure]]。
- 以当前有效已结束轮次为准。空取消、纯撤回标记不推进边界，撤回、替换、重启都要重算分组，见 [[native-effective-history]]。开启延迟不会撤销已提交的记忆或摘要，也不会因最新单位已有摘要而向前多保留一个单位。
- 已主动替换的轮次逐个跳过。组内部分覆盖时，剩余未覆盖轮次继续自动压缩；`3275f67` 修复过漏掉中间未覆盖轮次的情况。不要用最后一段摘要的结束轮号推断全段进度。

## 首次主请求的等待

- 早期 `1b992734` 第 4 轮先发出时只看到第 2 轮记忆，事后却已追到第 4 轮。为避免下一轮暂时看不到刚移出主请求的工具过程，改为允许立即发送，由新轮在构造首次模型请求前等待。
- 2026-12-17 用户把等待上限从 60 秒调至 5 分钟。`compressionWaitMs=300000` 是等待上限，完成就继续。超时使用上份有效记忆和问答，后台可继续。对同一个卡住的任务不反复等待。取消等待中的新轮不能连带取消上一轮后台任务。
- `8caf1d50` 第 8 轮约 73 万字符、两批、用时约 74.5 秒，第 9 轮实际等待约 67 秒。不能用结束到发送的间隔推算全部压缩耗时。输入框等待文案只在确实等待时出现。末尾未正常结束的组不会产生等待。

## 自动压缩伪文件编辑循环（2026-12-25 起，已随 `2c89395` 提交）

- 为解决 5 万字记忆每次全量重抄导致的膨胀与浪费，自动压缩给模型维护纯内存伪文件 `/memory.md`（`src/memory-editor.js`）。最终定稿为 **4 个与 DSH 原生同名但无 `file_path` 参数的内存工具**：`read`（零参数一次返回全部当前内存文本，右对齐空格补齐行号 + 单空格 + 原文，无竖线，附「行号不要放进 `old_string`」提示，空文件返回 `(empty file, 0 lines)` 说明，不截断）、`write`（`content` 整份覆写）、`edit`（原生语义：`replace_all` 默认 false 要求唯一匹配、`true` 替换全部、`new_string:""` 删除；空 `old_string` 或与 `new_string` 相同报错）、`finish_memory`（无参数结束）。不碰真实磁盘、不进 `ctx.tools`。主动 `/compact` 保持一次性纯文本输出。
- **预读当前记忆内嵌 `user` 消息（2027-01-01 `7acd6b8` 替代旧伪造 `read`）**：旧版曾在 `[system, user]` 后注入伪造的 `assistant(tool-call read {})` + `tool(readResult)` 省首轮调用，但官方 DeepSeek 适配器（`dsh-llm-deepseek`）在 `compressionReasoningEffort: 'default'` 时默认开启 `effort: 'high'` / `thinking: enabled`（即使 `purpose: 'compaction'`），拒绝不带 `content[].thinking` 的助手工具消息并报 `INVALID_REQUEST: The 'content[].thinking' in the thinking mode must be passed back to the API.`。现改为每批首轮只发干净的 `[system, user]`，把 `runMemoryEditTool('read')` 预读结果直接嵌进 `user` 的 `[Current /memory.md]` / `<current-memory>` 段（`escapeMaterial` 同步转义 `current-memory`）；`tools` 模式仍无 `<previous-memory>`（`text` 模式与主动 `/compact` 保留 `<previous-memory>`），多批次后续批次同样在 `user` 内嵌入上一批更新后的 `workingMemory`。
- **轮次与防呆**：不设固定轮次上限（已删除 `MEMORY_EDIT_MAX_ROUNDS` 和纯文本兜底）。模型一轮内工具按顺序对最新内存字符串执行：若前面已有工具报错再调 `finish_memory`，不结束本批而是回传明确错误要求先修复失败项；前面全部成功且文件非空时调 `finish_memory` 才停止后续写入并补发 `Skipped` 配对结果。只有本轮无工具错误、未超字数上限且文件非空时，调了 `finish_memory` 或至少成功 1 处 `edit`/`write` 才会结束本批。只调 `read` 不算完成会继续加轮；任一工具报错则保留成功修改、把全部配对结果回传后自动加一轮只修失败项。绝不从模型纯文本覆盖记忆：纯文本回复只追加 user nudge 提醒改用工具（无有效纯文本如仅输出 reasoning 时不追加 `content: []` 空助手消息，末尾已是提醒消息则合并）；连续 3 轮纯文本或连续 10 轮无有效进展（超上限、文件为空、纯报错或纯读取都不清零无进展计数）抛错走失败重试并保留旧记忆。已有两行空记忆（`## Memory\nNothing to retain.`）时不清空成空串，连续空记忆轮次可直接调 `finish_memory` 结束；文件确实为空时调 `finish_memory`（或被 `edit` 删空）在循环内返回错误/提醒让模型用 `write` 补写，不直接整次判失败。`collectMemoryStream` 只放行 `stop` 和 `tool-calls` 两种结束原因；`2027-01-01`（`7acd6b8`）起不再过滤空白 `reasoning` 与空 `text` 块，按流式顺序 1:1 保留以保证多轮工具回放时 `replayState.blocks` 完整透传（注：已通过假适配器单测，真实官方 DeepSeek 是否接受空白思考块原样回传仍待实机验证）。2026-12-26 同步精修提示词与工具描述：区分局部小锚点 `edit` 与超半篇 `write`、明确无需改动直调 `finish_memory`，并将防膨胀规则移入双模式共用段，见 [[compression-prompts]]。
- 测试适配注意：共享假适配器 `test/helpers/host.mjs` 会把带记忆工具请求返回的纯文本桩包装成 `write`+`finish_memory` 工具调用（`rawText:true` 可跳过包装以测试纯文本拒绝）；`test/compression-groups.test.mjs` 的自定义模拟器需从 `user` 消息 `messages[1]` 读取 `<current-memory>` 并返回工具调用。
- **记忆压缩模式设置 `compressionMode`（2026-12-25 追加，已随 `2c89395` 提交）**：`src/settings.js` 新增 `compressionMode`，合法值为 `'tools'`（默认）和 `'text'`，非法值拒绝/回退默认。`src/client.js` 设置页「自动压缩策略」卡片首行用下拉框切换（中英文案 `settings.mode*`），全局即时生效：`compressOnce` 每次 attempt 开头实时读 `ctx.get('slimSettings')?.get().compressionMode`，下一次自动压缩即用新模式，旧会话无需重开。`text` 模式走旧版直接输出：发 `[system, user]`、`buildCompressionUserPrompt({ mode:'text', previousMemory })` 用 `<previous-memory>` 段和原版 Task 文案、`buildCompressionSystemPrompt('text')` 用原版 `## Output`（`OUTPUT_RULES` 禁工具 + `## Memory` 开头输出全文）、请求不传 `tools`、用 `collectStreamText(stream, signal, usageOut)` 收纯文本提交；`tools` 模式走上面的伪文件循环。两种模式共用 `ctl.mutate` 提交、校验、`maxMemoryChars` 限制、`state.memory.summary` 续接和累计统计；主动 `/compact` 不受 `compressionMode` 影响。
- 压缩记录保存 `totalInputChars`（每次实际发给模型的完整消息字符 + 工具定义字符逐次累加）、`totalOutputChars`（模型所有轮次输出文本 + 工具参数累计字符），以及与宿主 `dsh-token-meter` 对齐的四桶互斥 token（`inputTokens`/`uncachedInputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens`，由 `src/usage.js` 归一化，历史无 `cacheWriteTokens` 记录按 0 兼容）。`2027-01-01`（`7acd6b8`）起 `collectStreamText` 与 `collectMemoryStream` 均对齐宿主口径：**单条流只取最后一个 `usage` 块**（避免同流多块重复叠加），跨流再累加；被放弃或未勾选的 `/compact` 预览消耗单独记入 `history.usageEvents` 账本，会话汇总由 `SlimHistoryService.compressionUsage()` 供输入框用量胶囊合并，见 [[desktop-runtime]]。同日起 `compressOnce` 按每次 attempt 增量传 `accumulateUsage: true`（`runActiveCompaction` 同口径），由 `compression-history.js` 累加而非覆盖，避免跨次重触发覆盖旧消耗或单次重试双算。保留旧 `inputChars`/`outputChars` 兼容字段；进行中 `beginAttempt` 不写 `totalInputChars: 0`（保持 `null` 避免误显 `0`）；2026-12-26 起交互式与非交互主动 `/compact` 同样落盘真实 `durationMs`、`attempts`、累计字符和流式 token。

## 失败要有边界

- 回答已在历史中，参考问答按整轮取舍。现有记忆和本组新材料优先。单位过大时按实际剩余空间动态分批，避免固定切片挤出大量小尾巴。分批中间结果仅用于下一批，整组完成并校验后才提交。
- 区分请求上下文超窗和生成输出截断。前者先让出可选的历史参考，再缩小批量。后者有界提高输出预算，再缩小材料。不能无限放大额度或让失败的队列在 `finally` 中不断启动。
- 当前版本这两类恢复最多尝试 6 种条件。一次触发的额外重试次数另算。保留路由、有效历史依据和进度，重启也要尊重耗尽状态。打开会话或发送前不反复等待已耗尽重试的单位。2027-01-01 起耗尽重试的单位在同路由、同历史指纹下暂停：`enqueueTurnCompression`（延迟 0 与 `> 0` 均经 `oldestUncoveredUnitExhausted` 按最早未覆盖组拦截）不再随新轮重复入队，直至切换更大上下文/输出的压缩模型、`/compact` 覆盖该组或历史变更后才解除并顺序补齐；非耗尽的普通失败仍可由下一正常轮重试。暂停提醒复用输入框旁单行省略条（`nowrap + ellipsis`），文案精简且前置「已暂停 + 换更大模型或运行 `/compact`」；实时会话通过 `registerLive` 快照带入真实 `ctl.config` 压缩路由（冷读不拿空配置猜主模型，免误藏自定义压缩模型提醒），切路由后提醒直接返回 `null` 消失，暂停提醒 ID 附 `:paused:${provider}:${model}` 隔离跨模型关闭。
- **传输报错与闷声挂死无空闲超时（2026-12-27 实测）**：`src/compression.js` 调用 `ctx.llm.stream` 只传任务取消信号，**没有单次请求超时或流空闲超时**；`compressionWaitMs`（300 秒）只限制下一轮发主请求前等多久，不会掐断后台压缩连接。明着报错（`NO_ADAPTER`、限流、`404`）会立即收到错误结束块并在 `compressionRetryDelayMs * attempt`（默认 500ms）后重试；但对端占着连接不吐数据也不关时，只能等到对端断开（`session-b81ec458` 第 4 轮压缩耗时 158.9 秒、报错 `terminated: other side closed (UND_ERR_SOCKET)`、第 2 次命中缓存完成；同日 `fenghe / deepseek-flash` 主对话亦两次无内容块干等 67.4s / 396.9s 后报 `other side closed`）。压缩记录只存跨尝试累计的 `durationMs`、`totalInputChars`、`totalOutputChars` 与最后一次错误，不分开记每次尝试耗时；`2026-12-27` 确认插件本身无 bug，暂不改动，若后续频繁出现挂死再考虑加独立于任务 `signal` 的宽松空闲超时与分次耗时记录。
- 失败要提示原因、已保留内容和可选恢复办法。保留已有有效记忆、问答和原始记录。`/compact` 现为独立的主动压缩，见 [[active-compaction]]。遇到“成功但正文不可信”另看 [[summary-corruption]]。
