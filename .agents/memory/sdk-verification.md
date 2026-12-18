---
name: sdk-verification
description: "本机 SDK 验证与版本边界。运行隔离回归、复核云端结论、排查 Windows 测试目录或 DSH 升级兼容性时读。"
metadata:
  type: reference
  updated: 2026-12-18
---

# 本机 SDK 验证与版本边界

## 先选对验证层

- 2026-12-18 的 `d7fa9e8` 基于 DSH `0.3.0-rc.3`。对比其他版本的云端结论先确认 SDK、提交、是否真实触发了目标预设和操作。SDK 缺失属于验证环境问题。代码通过不等于正在运行的桌面已接管。
- `npm test` 侧重行为和回归。`npm run test:integration` 对比 Slim 与普通 PTC，重点看真实 `run_code` 内部调用和普通 PTC 不产生 Slim 压缩。`npm run test:native` 使用独立进程和受控适配器核查原生有效历史、插话、工具、撤回和冷重启。
- 活动重任务期间优先隔离验证。原生回放能验证适配器边界和状态恢复，不能证明 UI 已点击通过、真实线上模型记忆质量、缓存命中或网关最终请求。`9131b1f7` 在这些测试通过后仍出现正文失真。
- 2026-12-17 用户说明本地路由的旧模型显示名尾缀 `1017` 未随实际切到 `1214` 而更新。记录日志标识与用户说明，不能用别名推导具体后端版本、推理语言或故障归属。换路由后重新核实。

## Windows 上可复用的验证经验

先核对当前安装路径。此前本机 Electron 内置 SDK 的原生隔离验证可在仓库目录的独立 PowerShell 进程使用以下环境。仅限测试进程，避免改全局环境或用该环境启动正常桌面。

```powershell
$env:DSH_NODE_EXECUTABLE = 'I:\DeepSeek Harness Desktop\DeepSeek Harness.exe'
$env:DSH_INSTALL_DIR = 'I:\DeepSeek Harness Desktop\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE .\scripts\integration-native.mjs 2>&1 | Out-String
$LASTEXITCODE
```

- 用管道等子进程结束，检查退出码与场景汇总，不以启动进程或无输出当成功。当前脚本支持 `DSH_TEST_TMPDIR`，宿主镜像路径在 Electron 的虚拟 `app.asar` 内时，普通 Node 或 Windows 目录联接未必能直接访问。
- 早期脚本清理临时目录时曾观察到受跟踪的 `.codegraph/.gitignore` 消失，已恢复，未确认因果。现在隔离脚本用副本，别恢复指向真实仓库的递归清理方式。测试前后比较 Git 状态，保留已有 CodeGraph 改动。
- Windows 测试图片的只读属性也曾导致清理失败，原生脚本已有处理。若提前退出留下 `.native-sdk-*`，先辨认本次目录、真实路径和内容。历史清理授权不覆盖新目录。
