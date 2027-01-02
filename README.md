# Essence

让 DeepSeek Harness 的长对话少带些旧日志。Essence 自动整理每轮工具输出，保留问答和工作记忆，需要核对细节时，模型还能回查原文。

[下载安装包](https://github.com/World-false/dsh-essence/releases/latest/download/dsh-essence.zip) · [安装指南](#安装) · [完整演示（1080p，含旁白，46 秒）](https://github.com/World-false/dsh-essence/releases/download/v0.1.1/dsh_essence_launch_1080p30.mp4)

[![Essence 演示：自动整理历史工具记录，拖选对话并预览压缩结果](https://raw.githubusercontent.com/World-false/dsh-essence/v0.2.3/essence.gif)](https://github.com/World-false/dsh-essence/releases/download/v0.1.1/dsh_essence_launch_1080p30.mp4)

## 安装

适用于 DeepSeek Harness（DSH）0.4.0-rc.1 及以上。

1. 下载上方的 **dsh-essence.zip**，解压到固定位置。确认解压出的 `dsh-essence` 文件夹内有 `package.json` 和 `cordis.patch.yml`。
2. 在支持本地插件的桌面端，通过插件管理器选择这个文件夹。使用 DSH 命令行时，在该文件夹的上一级目录运行以下命令。示例安装到 `web`，请按实际使用的 profile 替换。

   ```sh
   dsh plugin --profile web add ./dsh-essence
   ```

3. 重载插件或重启 DSH。新建空白会话，在预设列表里选择 **Essence-标准** 或 **Essence-PTC**。本地安装可能引用原文件夹，请保留它。

沿用标准工具调用方式时选 **Essence-标准**。习惯用代码编排工具时选 **Essence-PTC**。两者提供相同的记忆和压缩功能，原生预设及默认选择保持不变。

## 日常使用

- **自动整理**。正常聊天即可。默认每轮结束后在后台更新工作记忆；长会话下会自动防止记忆流水账膨胀，并支持在持续增长时触发按主题的软整理（无硬字数截断）。打开会话顶部的「压缩」页可查看摘要、记忆和各轮状态。
- **失败不空转**。自动压缩多次失败后会暂停重试，对话上方明确提醒你切换更大的模型或用 `/compact` 恢复；已覆盖的记忆和原文都保留，不会每轮重复发出一次注定失败的请求。
- **手动精简**。在桌面端输入 `/compact`，点选或拖选轮次，可临时选择本次压缩使用的模型或思考档位，对照原文、摘要和预计变化，确认后再替换。预计变长的部分默认不勾选。
- **回查细节**。需要复核时，直接请模型查找早先的对话或工具输出。模型可用 `read_chat_turn` 和 `read_tool_call` 读取有效历史。插件不会改写原始会话日志。
- **调整时机与模型**。在「设置 → Essence」里可隐藏不使用的预设入口、指定专门的自动压缩模型与思考档位（默认跟随当前会话模型），或增加自动压缩延迟轮数（0–100），让最近几轮保留完整工具过程。新会话会保存各自的延迟设置。
- **查看真实用量**。输入框底栏的 Token 用量默认包含压缩调用：胶囊和弹窗显示主对话与本会话全部压缩用量合并后的数字，弹窗底部另有一行小计注明其中压缩用量；可在「设置 → Essence」中关闭，恢复为仅显示主对话用量。

自动整理会额外调用模型，下一轮请求有时需要等待记忆更新。演示中的 53% 是所选四轮内容的预估缩减比例，实际用量和费用取决于对话内容及模型。

## 进阶配置

大部分选项（包括自动压缩模型、思考档位与延迟轮数）可直接在桌面端 **设置 → Essence** 调整。如需自定义静态兜底压缩路由、上下文阈值或等待时间，可在对应 profile 的 `cordis.patch.yml` 中配置 `slim-runtime`（全部可选）：

- `summarizationProvider` / `summarizationModel`：静态兜底的压缩摘要模型路由（设置页未指定时生效，留空则跟随当前会话模型）。
- `thresholdRatio`：上下文预估裁剪阈值，默认 `0.82`。
- `compressionWaitMs`：新一轮请求等待上一轮压缩的最长时间，默认 `300000` 毫秒（5 分钟）。
- `compressionDelayTurns`：新会话默认自动压缩延迟轮数，默认 `0`。

## OpenCode 版

仓库中的 `opencode-essence/` 是同一套 Essence 压缩机制在 OpenCode V2 上的服务端插件移植，独立的 `package.json` 和测试。安装与选项见该目录的 README。
