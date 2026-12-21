---
name: desktop-runtime
description: "桌面端挂载、设置与压缩页。安装或重载插件、隐藏预设后仍被默认选中、双预设切换、重复接管或压缩页消失时读。"
metadata:
  type: reference
  updated: 2026-12-20
---

# 桌面端挂载、设置与压缩页

## 本机的三层状态

- 2026-12-20 改名后后台压缩正常，主动压缩与设置入口同时消失。DSH 用包名加载客户端，`src/client.js` 的 `__ModuleLoader__.load` 注册 ID 必须匹配 `package.json` 的 `name`。本机 Desktop 加载器隔离复现旧 ID 失败，改为 `dsh-essence` 后模拟界面成功注册两处入口。`test/recovery.test.mjs` 现对照清单校验，不能写死旧名。设置栏目 ID 和 RPC 仍可保留旧名。

- 2026-12-20 改名后仓库为 `World-false/dsh-essence`，Desktop 的 bundle、依赖和 `profiles/desktop/node_modules/dsh-essence` 链接用新包名，本机工作区仍是 `G:\DSH 插件开发\dsh-slim`。旧包名 `dsh-slim` 在 npm 对应其他插件，不要按旧名安装。预设 ID、RPC 路径和 `storages/dsh-slim` 仍沿用原值以兼容会话。

- 2026-12-19 核对 Windows Desktop 的 `profiles/desktop/node_modules/dsh-slim` 是指向本仓库的目录链接。更新仓库会同时改变插件磁盘文件，运行中的控制器可能仍是旧版。分别核实磁盘文件、后端预设与会话、前端页面三个状态。
- 已独立验收的版本切到这个链接目录后，通常完整退出并重新打开 DSH 即可。用户明确表示只剩重启时可以交给他自己做。不要为确认同一次切换反复重装、重跑整套验收，或把磁盘已更新说成运行态已核实。
- 仓库 `cordis.patch.yml` 的包级 `dsh-essence` 挂载供状态和客户端发现。用户 profile 的同名文件用途不同。早期安装中曾发现界面并行改动模型设置，别把不相关变更回滚。
- 旧机器安装曾遇到 pnpm 的 `virtualStoreDir` 使用联接前路径而宿主使用真实盘路径。先确认路径身份、宿主使用的 pnpm 和现有记录。这是当时单机排障，不是新安装步骤。正常安装用官方插件管理器，不要默认重装依赖或修改 profile。

## 两种预设共存与切换

- `preset-slim` 显示为 `slim-ptc`，内部 ID 保留 `slim` 以兼容旧会话。`preset-slim-standard` 显示为 `slim-标准`，ID 为 `slim-standard`。两者各挂一份 `dsh-slim/runtime`，客户端识别两个 ID，状态命名空间仍为 `slim`。
- 一个会话只选择一个预设。为响应切入与切出，两个运行时都可能收到全局 `session/event`。`src/index.js` 根据实际挂载的预设和各实例的 `presetId` 判断归属，`activeOwner` 在交接时解除旧控制器。标签或压缩重复时，查同一会话是否被接管两次，不能仅凭两个监听器都收到事件判错。
- 会话创建时可能先是 PTC，然后在首条消息前选择 Slim。用空白会话反复切换两个 Slim 和原生预设，检查切出、切回及冷启动，见 [[sdk-verification]]。不要要求用户在首轮开始后切换已锁定的预设。

## 设置页的显示开关（2026-12-19）

- 「设置 → Slim」的两个预设默认都显示。关闭只过滤宿主导出的预设列表，旧会话仍要能续聊、回查和查看压缩页。已打开的空白页可能留着旧列表，先新建空白会话查看。
- DSH 0.3.0-rc.4 隔离验证过，若被隐藏的 Slim 恰好是宿主默认预设，未指定预设的新会话仍可能用它。提示用户在软件预设设置中另选默认项，不代改默认值或卸载运行时。
- 数字输入框控制 [[automatic-compression]] 的新会话默认延迟轮数，保存后已有会话不变。设置由所有者接口读写，默认路径为 `$DSH_HOME/storages/dsh-slim/settings.json`，自定义存储位置时看 `src/settings.js`。

## 两次容易误诊的故障

- 新前端和查询接口已热更新，老运行时却不写逐轮历史。用户实测关掉再打开插件也未完成替换。先检测实际新标签、工具参数、最新逐轮记录，别只看版本号。需要完整重启时等其他任务结束，由用户安排，再新建空白 Slim 会话核验。
- `d1eb5e7e` 对应的插件页曾报 `cannot get property "locale" without inject`，压缩标签、等待提示和失败提醒一起消失，后台仍在压缩。已通过 `package.json` 的 `dsh.client.inject` 补齐 `@deepseek-ai/dsh-client-locale`，同类故障先查页面同步及依赖。页面重试只能证明前端是否恢复。

## 原生界面体验

- “压缩”与“对话”“轨迹”并列。历史摘要和自动记忆分别展示，列表按需展开完整正文。当前记忆存在但旧会话没有逐轮记录是允许的。等待提示在输入框底部，正在等待时才有。最终自动失败才给一次可关闭提醒，主动失败通过命令返回。
- `7831eca` 修过三个容易漏测的状态。当前记忆首次失败后自动恢复时列表也要补齐。单条详情失败后收起再展开要重试。补压成功后旧错误只能标为“上次失败”。切换会话、刷新和重启后还要检查旧响应是否串到新会话。
- 本机曾另用 `dsh-prompt-layer` 通过用户 profile 的 `insert` 挂载，将 `AGENTS.md.bak` 注入系统层，普通 `AGENTS.md` 则是工作区说明。未显示 bundle 卡片不代表运行时没有插件。排查指令来源要查实际挂载和系统段，别把这两层当作 Slim 注入。
