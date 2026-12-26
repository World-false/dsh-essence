---
name: sdk-verification
description: "本机 SDK 验证与版本边界。运行隔离回归、复核云端结论、排查 Windows 测试目录或 DSH 升级兼容性时读。"
metadata:
  type: reference
  updated: 2026-12-23
---

# 本机 SDK 验证与版本边界

## 路径显示改写坑（2026-12-25 实测）

- 本机 `I:\` 根下的桌面安装目录真名在 `DeepSeek` 后**有空格**再接 `Harness`、再空格接 `Desktop`（即三段名，不是 `DeepSeekRuntime` 连在一起），里面的可执行文件名同样在 `DeepSeek` 后有空格再接 `Harness`。工具回显文本会把其中的 `Harness` 字样替换成 `Runtime`，导致眼睛和 `read` 显示出来的路径与实际字节不一致（手抄显示路径去 `Test-Path`/`spawnSync` 会报 ENOENT，进而误判目录被删除）。
- 规避办法：在脚本里用 `fs.readdirSync('I:/').find(n => /^DeepSeek/.test(n) && /Desktop$/i.test(n))` 枚举真实目录名，再拼接可执行文件名和 `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`（`integration-native.mjs` 的 `DSH_INSTALL_DIR` 必须指到 `@deepseek-ai/dsh` 包目录，不是上层 `dsh` 目录），用 `child_process.spawnSync` 启动。仓库脚本与 `$env:DSH_NODE_EXECUTABLE` 磁盘上的原值本来就是对的，不要凭回显去改它们。原生集成也要隔离 `DSH_HOME`（或在脚本内已隔离 `home` 的前提下跑，脚本第 36 行自己会建临时 `home`）。

## 先选对验证层

- `d7fa9e8` 原先在 DSH `0.3.0-rc.3` 上验证。2026-12-19 在 Windows 桌面内置 `0.3.0-rc.4` 上，用 `git archive` 导出的 `d8b80ef` 临时副本通过了单元及行为测试、原生 SDK 场景与四预设集成测试。这样可以先验收云端提交，避免改动桌面直接挂载的工作区。复测时核对实际提交、SDK 版本与预设。
- `npm test` 侧重行为和回归。`npm run test:native` 用独立进程和受控适配器核查有效历史、插话、撤回、分叉和冷重启。`npm run test:integration` 在同一宿主加载原生 PTC、标准及两种 Slim，核对工具差异、切换、主动压缩和重启。检查两种 Slim 都没有 `time-context`、原生标准模式仍有时间提醒，原生预设均无 Slim 压缩。
- 活动重任务期间优先隔离验证。原生回放能验证适配器边界和状态恢复，不能证明 UI 已点击通过、真实线上模型记忆质量、缓存命中或网关最终请求。`9131b1f7` 在这些测试通过后仍出现正文失真。
- 验证重启前的记忆是否已保存时，不要只等模型调用次数或历史条数。`baa248a` 验收时出现过第 2 轮标题配到第 1 次模拟正文，模型流一启动计数就会增加。`test/settings-and-delay.test.mjs` 现等待磁盘 `memory.coversThroughTurn` 达标且 `overview.active` 为假。判断下一轮实际拿到了什么仍要看首次主请求。
- 2026-12-17 用户说明本地路由的旧模型显示名尾缀 `1017` 未随实际切到 `1214` 而更新。记录日志标识与用户说明，不能用别名推导具体后端版本、推理语言或故障归属。换路由后重新核实。

## Windows 上可复用的验证经验

- 2026-12-20 在 `c475c9f` 与 2026-12-23 两次复现：直接运行 `npm test` 时，`test/recovery.test.mjs` 的 3 项首请求等待用例和 `test/compression-view.test.mjs` 的所有者 RPC 用例在 5 秒处超时。这些用例加载状态插件 `dsh-essence`（`src/status.js`）时会读取真实 `$DSH_HOME/storages/dsh-slim/settings.json`；当桌面端设置了非零延迟轮数（如 1）时，仅传会话 `storageDir` 不足以隔离，第 1 轮不会触发压缩。在独立测试进程中将 `DSH_HOME` 指向临时空目录后，2026-12-23 重跑上述两文件分别 11/11（1.2s）和 14/14（0.7s）全过。勿修改真实桌面设置来跑测试。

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
