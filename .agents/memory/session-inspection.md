---
name: session-inspection
description: "按会话 ID 核查 Slim。收到 session-…、核对每轮等待、上下文顺序、记忆质量或工具原文时读。"
metadata:
  type: reference
  updated: 2026-12-18
---

# 按会话 ID 核查 Slim

## 只读核查顺序

1. 本机 `%USERPROFILE%\.dsh` 是指向 `E:\dev-data\dsh` 的目录联接。宿主根目录或 profile 可能变化。按给出的完整 ID 在 `$DSH_HOME/sessions/<工作区编码>/<session-id>/session.v4.jsonl.zstd` 定位，不要只按会话标题猜。活动会话先记下检查到的最后一个完整事件。
2. 这是多帧 Zstandard 压缩的 JSONL。只解第一帧会漏掉后续轮次。使用支持串联帧的读取方式，分清头记录与事件。Node 24 可逐帧解压，尾帧正在写入时重读。检查初始预设、最后有效的 `agent-preset/selected`、系统消息中的 Slim 规则和工具，不能从项目目录或模型的自我介绍推断预设。
3. 默认状态目录为 `$DSH_HOME/storages/dsh-slim/sessions`。显式 `storageDir` 优先，另有宿主 `dshHomePath`，以 `src/storage-dir.js` 为准。键是完整 `session-…` 字符串 UTF-8 的 SHA-256 小写十六进制，包含前缀。`<键>.json` 是当前状态，`compression/<键>.json` 是索引，`compression/<键>/<结束序号>.json` 是自动正文，同序号的主动正文为 `active-<结束序号>.json`。旧会话可能只有最新记忆，不能补造历史。
4. 按原生轮号、`turn/end` 的 seq 和记录 kind 关联。分开记录完成、中断、无有效内容、失败、耗尽、主动接管、空记忆和成功。核查 `memory`、`compaction`、`archive`、实际正文和后续是否引用，不能只数文件。`summaryDigest` 可与正文的 SHA-256 对照。
5. 用原生 `turn/start`、首次 `step/start`、上轮压缩 `finishedAt` 和命令时间判断等待。新轮可先被接纳。压缩是否赶在首次请求前写入，比事后看到最新记忆更重要。等待、排队与用户主动停止要分开。

## 评价回答和摘要

- 对每个关键结论交叉看原始提问、最终回复、当时有效的工具结果、当轮自动记忆、主动摘要及下一轮行为。检查用户的最新纠正和授权有没有被覆盖、是否捏造编号、是否仍把已完结任务当待办。注意普通模型算错、摘要把错误传播下去和工具本身出错是三件事。
- 还原第 N 轮时只给当时已有的有效前缀、那时已提交的有效记忆和摘要。`captureEffective` 配合 `buildSlimMessages` 可做本地回放。只有确认全为追加才可用 `test/helpers/memory-fixture.mjs` 的 `appendOnlySession`。涉及替换、投影或分支时用相应版本原生 SDK。
- `ad2a5e3c` 曾出现模型自述顺序与适配器回放不一致。旧摘要缺失时用占位只能验证排列。今天的代码回放历史数据不能证明当时网关收到了什么。若出现明显错字或杂语先看 [[summary-corruption]]。
