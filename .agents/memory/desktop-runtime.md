---
name: desktop-runtime
description: "桌面端挂载、设置与压缩页。核对 Essence 改名、安装或重载、隐藏预设仍被默认选中、双预设切换、普通与分叉子代理的预设、重复接管或压缩入口消失时读。"
metadata:
  type: reference
  updated: 2027-01-01
---

# 桌面端挂载、设置与压缩页

## 本机的三层状态

- 2026-12-20 改名后后台压缩正常，主动压缩与设置入口同时消失。DSH 用包名加载客户端，`src/client.js` 的 `__ModuleLoader__.load` 注册 ID 必须匹配 `package.json` 的 `name`。本机 Desktop 加载器隔离复现旧 ID 失败，改为 `dsh-essence` 后模拟界面成功注册两处入口。`test/recovery.test.mjs` 现对照清单校验，不能写死旧名。设置栏目 ID 和 RPC 仍可保留旧名。改包名验收要验证客户端实际注册。此前仅核对模块路径、加载后端并通过 SDK 回归，漏掉了这个问题。

- 2026-12-20 改名后仓库为 `World-false/dsh-essence`，Desktop 的 bundle、依赖和 `profiles/desktop/node_modules/dsh-essence` 链接用新包名，本机工作区仍是 `G:\DSH 插件开发\dsh-slim`。旧包名 `dsh-slim` 在 npm 对应其他插件，不要按旧名安装。预设 ID、RPC 路径和 `storages/dsh-slim` 仍沿用原值以兼容会话。

- 2026-12-23 核对 Desktop 的 `dsh-essence` 仍链接本仓库。更新仓库会同时改变插件磁盘文件，运行中的控制器可能仍是旧版。分别核实磁盘文件、后端预设与会话、前端页面三个状态。
- 已独立验收的版本切到这个链接目录后，通常完整退出并重新打开 DSH 即可。用户明确表示只剩重启时可以交给他自己做。不要为确认同一次切换反复重装、重跑整套验收，或把磁盘已更新说成运行态已核实。
- 仓库 `cordis.patch.yml` 的包级 `dsh-essence` 挂载供状态和客户端发现。用户 profile 的同名文件用途不同。早期安装中曾发现界面并行改动模型设置，别把不相关变更回滚。
- 旧机器安装曾遇到 pnpm 的 `virtualStoreDir` 使用联接前路径而宿主使用真实盘路径。先确认路径身份、宿主使用的 pnpm 和现有记录。这是当时单机排障，不是新安装步骤。正常安装用官方插件管理器，不要默认重装依赖或修改 profile。

## 两种预设共存与切换

- 从 `5f513f5`（0.1.1）起，`cordis.patch.yml` 注册的预设名称为 `Essence-PTC` 和 `Essence-标准`。英文设置页的 `Essence-Standard` 对应同一个 `Essence-标准`，不要新增预设。模型上下文仍沿用 Slim 历史标记，见 [[context-labels-and-cache]]。原预设 ID `slim` 和 `slim-standard` 保持不变。两者各挂一份 `dsh-essence/runtime`，客户端识别两个 ID，状态命名空间仍为 `slim`。
- 一个会话只选择一个预设。为响应切入与切出，两个运行时都可能收到全局 `session/event`。`src/index.js` 根据实际挂载的预设和各实例的 `presetId` 判断归属，`activeOwner` 在交接时解除旧控制器。标签或压缩重复时，查同一会话是否被接管两次，不能仅凭两个监听器都收到事件判错。全局默认工具名（`setProgramToolName`，2027-01-01 修正）按预设来源登记并随卸载清理，双预设共存时标准预设默认的 `run_code` 不覆盖 PTC 的自定义名，且同一来源改回 `run_code` 或卸载后可正常回退。
- 会话创建时可能先是 PTC，然后在首条消息前选择 Slim。用空白会话反复切换两个 Slim 和原生预设，检查切出、切回及冷启动，见 [[sdk-verification]]。不要要求用户在首轮开始后切换已锁定的预设。

## 普通与分叉子代理（2026-12-23）

- 本地 `cordis.patch.yml` 中，普通子代理未指定 `agent_preset` 时，Essence-PTC 默认用原生 `ptc`，Essence-标准默认用原生 `standard`。`subagent_fork` 沿用父会话的预设组合。是否能复用父记忆还要单独校验继承的有效前缀，见 [[memory-provenance]]。
- 本机两个 Essence-标准父会话的 17 次普通调用均未指定预设。子会话头和 `agent-preset/selected` 均为 `standard`，`isSeeded=false`，未发现对应的 Slim 状态。该样本只验证标准模式的普通调用，未实测 PTC 或分叉启动。

## 设置页的显示开关（2026-12-19）

- 「设置 → Essence」的两个预设默认都显示。关闭只过滤宿主导出的预设列表，旧会话仍要能续聊、回查和查看压缩页。已打开的空白页可能留着旧列表，先新建空白会话查看。
- DSH 0.3.0-rc.4 隔离验证过，若被隐藏的 Slim 恰好是宿主默认预设，未指定预设的新会话仍可能用它。提示用户在软件预设设置中另选默认项，不代改默认值或卸载运行时。
- 数字输入框控制 [[automatic-compression]] 的新会话默认延迟轮数（2027-01-01 起限制 `0–100`，`+` 按钮在 `100` 时禁用，旧磁盘设置 `> 100` 加载时封顶为 `100`），保存后已有会话不变。设置由所有者接口读写，默认路径为 `$DSH_HOME/storages/dsh-slim/settings.json`，自定义存储位置时看 `src/settings.js`。
- 同一分组的「记忆压缩模式」下拉框（`compressionMode`：`tools` 默认 / `text` 旧版直接输出）与延迟轮数不同：它**全局即时生效**，压缩时实时读取，作用于所有会话的下一次自动压缩，不动手动 `/compact`。
- `2027-01-01`（`7acd6b8`）新增「Token 用量统计包含压缩调用」开关（`includeCompactionInUsage`，默认开启），全局生效，控制输入框底部用量胶囊是否合并本会话的后台与手动压缩用量。
- **Windows 全权限 Git Bash 探测缓存与中止退出码（2027-01-01）**：`createGitBashManager.getBashInfo()` 使用正结果 10 分钟 / 负结果 20 秒 TTL 缓存，遇 `ENOENT` 自动失效；设置页点「重新检测」（`getShellInfo({ refresh: true })`）经 `slimSettings.onShellRefresh` 同步失效运行时缓存（卸载自动退订）。`parseExitStatus` 识别 `[exit code: null]` 与负退出码，不再兜底为 `exit 0`；历史概览对 `exitCode: null` 显示「已中止，退出码未知」。

## 两次容易误诊的故障

- 新前端和查询接口已热更新，老运行时却不写压缩历史。用户实测关掉再打开插件也未完成替换。先检测实际新标签、工具参数、最新压缩记录，别只看版本号。需要完整重启时等其他任务结束，由用户安排，再新建空白 Slim 会话核验。
- `d1eb5e7e` 对应的插件页曾报 `cannot get property "locale" without inject`，压缩标签、等待提示和失败提醒一起消失，后台仍在压缩。已通过 `package.json` 的 `dsh.client.inject` 补齐 `@deepseek-ai/dsh-client-locale`，同类故障先查页面同步及依赖。页面重试只能证明前端是否恢复。

## 原生界面体验

- “压缩”与“对话”“轨迹”并列。2026-12-26 压缩页顶部新增双标签：**「总览与记录」**（默认，保持原有历史摘要、当前补充记忆与按需展开的压缩记录，不增加初始 RPC 开销；记录展开详情在存在 token 字段时展示输入/输出/缓存读取 token）与**「发送上下文」**（切过去才按需调仅 `owner` 可访问的 `compressionContext`，随 `overview` 变化自动同步；基于 `projectSlimMessages` 同源顺序呈现主动摘要、自动补充记忆插入位、精简问答、归档提示和延迟保留轮，默认筛选「仅插件修改/注入」，延迟轮只传提问预览与统计不传长工具正文，冷会话诚实返回 `live: false` 不伪造历史）。一次自动压缩可以合并多轮。旧会话可能只有当前记忆，缺少历次记录。等待提示在输入框底部，正在等待时才有。最终自动失败才给一次可关闭提醒，主动失败通过命令返回。
- `7831eca` 修过三个容易漏测的状态。当前记忆首次失败后自动恢复时列表也要补齐。单条详情失败后收起再展开要重试。补压成功后旧错误只能标为“上次失败”。切换会话、刷新和重启后还要检查旧响应是否串到新会话。
- 本机曾另用 `dsh-prompt-layer` 通过用户 profile 的 `insert` 挂载，将 `AGENTS.md.bak` 注入系统层，普通 `AGENTS.md` 则是工作区说明。未显示 bundle 卡片不代表运行时没有插件。排查指令来源要查实际挂载和系统段，别把这两层当作 Slim 注入。
- **输入框 Token 用量合并与宿主禁忌（2027-01-01 `7acd6b8`，已核对 `app.asar`）**：宿主 `dsh-token-meter` 的 `tokenUsage` 投影只折叠 `assistant/message`、`assistant/attempt` 与 `llm/retry-started`（连宿主自带 `compaction/summary` 都不计），且 `ctx.sessionProjections` 不允许插件覆写已有投影键。**严禁通过向会话日志写入伪造 `assistant/attempt` 注入压缩用量**：会污染 `contextPressure` 占比环、触发 `deriveTurnTokenUsage` 失效清空单轮面板、破坏 v4 `requireStep()` 校验、误置 `failedAttempt: true` 并永久污染会话日志。正确做法是前端在 `conversation.composer.dock` 注册 `{ id: 'usage', order: 1, priority: -1 }` 顶替原生 `UsagePill`（`dsh-client-ui-slots` 明确支持同 `id` 更低数值 `priority` 覆盖），通过 `/dsh-slim` RPC `compressionUsage` 拉取 `SlimHistoryService` 汇总的四桶 `records + usageEvents`，与 `useProjection('tokenUsage')` 按宿主同口径合并（`src/usage.js`），通过可选 `configForms('ui-chat').performanceUsage` 兼容紧凑模式，开启且压缩用量 > 0 时在弹窗底部附「其中压缩用量」小计行。已知边界：自动压缩中途被打断那一次暂未计入；收起未丢弃的 `/compact` 预览待清理时才入账；设置与对话同屏未重挂载时切开关最多延后一次轮询（2–4 秒）；桌面端真实弹窗锚点渲染待实机目检。
