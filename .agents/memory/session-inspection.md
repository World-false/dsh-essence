---
name: session-inspection
description: "按会话 ID 核查 Slim。收到 session-…、核对预设、实际出站请求、思考记录是否丢失、压缩分组与等待、记忆质量或工具原文时读。"
metadata:
  type: reference
  updated: 2027-01-01
---

# 按会话 ID 核查 Slim

## 只读核查顺序

1. 本机 `%USERPROFILE%\.dsh` 是指向 `E:\dev-data\dsh` 的目录联接。宿主根目录或 profile 可能变化。按给出的完整 ID 在 `$DSH_HOME/sessions/<工作区编码>/<session-id>/session.v4.jsonl.zstd` 定位，不要只按会话标题猜。活动会话先记下检查到的最后一个完整事件。
2. 这是多帧 Zstandard 压缩的 JSONL。只解第一帧会漏掉后续轮次。使用支持串联帧的读取方式，分清头记录与事件。Node 24 的 `zstdDecompressSync` 与 `createZstdDecompress` 均默认在首帧停止，需按帧头魔数 `28 b5 2f fd` 切分逐帧解压，尾帧正在写入时重读。检查初始预设、最后有效的 `agent-preset/selected`、系统消息中的 Slim 规则和工具，不能从项目目录或模型的自我介绍推断预设。
3. 默认状态目录为 `$DSH_HOME/storages/dsh-slim/sessions`。显式 `storageDir` 优先，另有宿主 `dshHomePath`，以 `src/storage-dir.js` 为准。键是完整 `session-…` 字符串 UTF-8 的 SHA-256 小写十六进制，包含前缀。`<键>.json` 是当前状态，`compression/<键>.json` 存压缩记录索引与独立预览用量账本 `usageEvents`（2027-01-01 起）。旧会话可能只有最新记忆，不能补造历史。核对界面「Token 用量」时注意：`SlimUsagePill` 默认开启 `includeCompactionInUsage` 会把压缩用量合进界面数字（见 [[desktop-runtime]]），而原生 `session.v4.jsonl.zstd` 日志只含主对话事件。
4. 先确认会话当时加载的实现。2026-12-23 本地改为按单位压缩，旧实现逐轮追补。按当时的有效历史和会话延迟还原到期范围，不能用压缩记录数与原生轮数是否相等判断漏压。
5. 用原生轮号、`turn/end` 的 `seq`、记录 `kind` 和可用的 `recordId` 关联。核对 `memory`、`compactions[]`、`archive`、实际正文和后续引用。分段已生效时旧字段 `compaction` 仍可为空，见 [[memory-provenance]]。
6. 对照新轮 `turn/start`、首次 `step/start`、到期单位的 `finishedAt` 和命令时间。新轮可以先被接纳，重点看首次请求前哪份记忆已经提交。分清排队、实际等待、用户停止和失败退避。

## 按单位核查漏压与等待

- 只对有效已结束轮次分组。只有 `completed` 关闭单位，最近 N 个已关闭单位和末尾待定组都暂缓。假设延迟为 1，第 1、4、5 轮正常结束，第 2、3 轮异常。第 4 轮结束时第 1 轮到期，第 5 轮结束时第 2～4 轮一起到期。
- 先核对主动摘要实际覆盖的成员。即使第 4 轮已主动压缩，第 2、3 轮仍可能需要补压。自动记录仍以第 4 轮结束事件为锚点。旧记录可能没有区间，空记忆、无有效内容、暂缓、失败和耗尽也要分开判断。见 [[automatic-compression]]。

## 同一结束轮次可能有多次主动压缩

按 `src/compression-history.js` 的 `summaryPath` 在 `compression/<键>/` 下定位正文。自动记录为 `<结束序号>.json`，合组时取组结束轮 `turn/end` 事件的 `seq`。没有 `recordId` 的主动记录为 `active-<结束序号>.json`。有 `recordId` 的主动记录用 `active-seg-<短哈希>.json`，取完整 `recordId` 的 SHA-256 小写十六进制前 24 位。用 `summaryDigest` 与正文的 SHA-256 对照。递归压缩时还要比对生效分段的 ID 和正文，不能把旧记录或未确认预览当成当前摘要。

## 核对实际发出的主请求

- 原生日志记录接纳顺序，Slim 在主请求中会重新排列已识别的上下文。判断 [[context-labels-and-cache]] 的顺序是否生效，优先看 DSH 发出的 `messages`。首轮日志先出现用户提问不代表发给模型时也排在规则前面。
- 本机 DSH `0.3.0-rc.4` 曾启用实验性 Inspector 的 Host fetch 采集。有授权且采集尚保留时，可用 NodeJS 诊断的 Network 面板，或通过本机 Worker 的 `/json/list` 找到 `DeepSeek Harness Host`。端口以实际记录为准。用 `Network.enable` 和 `Network.getRequestPostData` 只核对目标会话，先确认请求体完整。不要导出密钥、请求头或无关会话。
- 按 `step/start` 时间筛选，用当前提问、前文、Slim 策略和工具定义交叉匹配，排除翻译、标题生成和压缩请求。对照消息角色、原文和当时已提交的摘要，工具定义与消息数组分开看。采集只能证明 DSH 发给网关的内容，无法证明网关有无再次改写。缺失、截断或无法唯一匹配时，明确标为回放或证据不足。

## 模型声称以前的思考丢了

- 先看会话状态的 `compressionDelayTurns`、主动摘要和压力归档。全局设置只决定新会话默认值，见 [[automatic-compression]]。区分原生日志、回查工具可见内容、DSH 出站请求和网关后续处理。核对记录是否一致即可，无需展示推理正文。
- 2026-12-19 的 `e4e3463d`（`slim-standard`，延迟 1000 轮）截至第 5 轮没有压缩或归档。模型查了目录和第 3 轮全文后声称推理未保存。实际第 5 轮三次主请求都带有前四轮的 `reasoning_content`，逐条与日志中的推理文本相同。[[history-lookup]] 的全文视图不含隐藏推理。这个样本只证明 DSH 发到了网关，无法证明网关继续转发、模型实际利用或其他渠道行为相同。

## 评价回答和摘要

- 对每个关键结论交叉看原始提问、最终回复、当时有效的工具结果、当轮自动记忆、主动摘要及下一轮行为。检查用户的最新纠正和授权有没有被覆盖、是否捏造编号、是否仍把已完结任务当待办。注意普通模型算错、摘要把错误传播下去和工具本身出错是三件事。
- 还原第 N 轮时只给当时已有的有效前缀、那时已提交的有效记忆和摘要。`captureEffective` 配合 `buildSlimMessages` 可做本地回放。只有确认全为追加才可用 `test/helpers/memory-fixture.mjs` 的 `appendOnlySession`。涉及替换、投影或分支时用相应版本原生 SDK。
- 旧摘要缺失时用占位只能验证排列。`ad2a5e3c` 曾出现模型自述顺序与适配器回放不一致。真实出站反例见 [[context-labels-and-cache]]。若出现明显错字或杂语先看 [[summary-corruption]]。
- 用户要求分析某个会话后，把结论按 [[session-analysis-log]] 追加一条；写清单次样本、证据和没验证到的部分，不把一次结果当成规律。
