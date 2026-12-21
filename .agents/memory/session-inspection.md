---
name: session-inspection
description: "按会话 ID 核查 Slim。收到 session-…、核对预设、实际出站请求、思考记录是否丢失、每轮等待、记忆质量或工具原文时读。"
metadata:
  type: reference
  updated: 2026-12-20
---

# 按会话 ID 核查 Slim

## 只读核查顺序

1. 本机 `%USERPROFILE%\.dsh` 是指向 `E:\dev-data\dsh` 的目录联接。宿主根目录或 profile 可能变化。按给出的完整 ID 在 `$DSH_HOME/sessions/<工作区编码>/<session-id>/session.v4.jsonl.zstd` 定位，不要只按会话标题猜。活动会话先记下检查到的最后一个完整事件。
2. 这是多帧 Zstandard 压缩的 JSONL。只解第一帧会漏掉后续轮次。使用支持串联帧的读取方式，分清头记录与事件。Node 24 可逐帧解压，尾帧正在写入时重读。检查初始预设、最后有效的 `agent-preset/selected`、系统消息中的 Slim 规则和工具，不能从项目目录或模型的自我介绍推断预设。
3. 默认状态目录为 `$DSH_HOME/storages/dsh-slim/sessions`。显式 `storageDir` 优先，另有宿主 `dshHomePath`，以 `src/storage-dir.js` 为准。键是完整 `session-…` 字符串 UTF-8 的 SHA-256 小写十六进制，包含前缀。`<键>.json` 是当前状态，`compression/<键>.json` 是索引。旧会话可能只有最新记忆，不能补造历史。
4. 按原生轮号、`turn/end` 的 seq、记录 kind 及可用的 `recordId` 关联。分开记录完成、中断、暂缓、无有效内容、失败、耗尽、主动接管、空记忆和成功。核查 `memory`、`compactions[]`、`archive`、实际正文和后续是否引用。旧字段 `compaction` 可在分段已生效时为空，见 [[memory-provenance]]。
5. 用原生 `turn/start`、首次 `step/start`、上轮压缩 `finishedAt` 和命令时间判断等待。新轮可先被接纳。压缩是否赶在首次请求前写入，比事后看到最新记忆更重要。等待、排队与用户主动停止要分开。

## 同一结束轮次可能有多次主动压缩

按 `src/compression-history.js` 的 `summaryPath` 在 `compression/<键>/` 下定位正文。自动记录为 `<结束序号>.json`，没有 `recordId` 的主动记录为 `active-<结束序号>.json`。有 `recordId` 的主动记录用 `active-seg-<短哈希>.json`，取完整 `recordId` 的 SHA-256 小写十六进制前 24 位。用 `summaryDigest` 与正文的 SHA-256 对照。递归压缩时还要比对生效分段的 ID 和正文，不能把旧记录或未确认预览当成当前摘要。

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
