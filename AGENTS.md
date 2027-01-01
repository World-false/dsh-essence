# memory index
<!-- memory-index:start -->
- [Essence（原 Slim）的目标与协作取舍](.agents/memory/slim-product-judgment.md) — 判断双模式共用行为、写云端执行提示词、选择开发或发布分支、处理 CodeGraph、安排验收或确认记忆授权时读。
- [按会话 ID 核查 Slim](.agents/memory/session-inspection.md) — 收到 session-…、核对预设、实际出站请求、思考记录是否丢失、压缩分组与等待、记忆质量或工具原文时读。
- [会话分析案例记录](.agents/memory/session-analysis-log.md) — 用户要求分析某个 DSH 会话时读；每次把结论追加进去。每条都是单次样本，不能外推。
- [补充记忆成功却混入错字和杂语](.agents/memory/summary-corruption.md) — 遇到摘要乱码、数字或链接损坏、模型误引旧记录时，先看实测证据与未决问题。
- [原生历史、撤回与中断](.agents/memory/native-effective-history.md) — 排查撤回内容重现、插话、空轮、分叉或其他插件兼容性时读。
- [角色、记忆标题与前缀缓存](.agents/memory/context-labels-and-cache.md) — 核对双模式上下文顺序、记忆位置、自动时间注入、标准模式的 PTC 提醒、环境位置、轮次标签或缓存回退时读。
- [压缩单位、会话延迟与失败退避](.agents/memory/automatic-compression.md) — 排查异常轮保留、多轮延迟与上限、首次请求等待、记忆压缩模式切换（tools/text）、伪文件编辑工具、DeepSeek 思考模式报错、压缩页真实统计、断连挂死超时、分段后漏压、超窗、耗尽暂停提醒或反复重试时读。
- [主动压缩的输入、替换与接管](.agents/memory/active-compaction.md) — 调整 /compact 的参考范围、分段或全量替换、递归摘要、预览提交及自动任务接管时读。
- [主动压缩尺子与预览确认](.agents/memory/compaction-ruler-and-preview.md) — 调整刻度、重叠选区、收起恢复、默认勾选或排查小窗口误提交时读。
- [两套记忆提示词的取舍](.agents/memory/compression-prompts.md) — 调整自动编辑工具提示词、分段参考与全量整合、比较输入成本、研究记忆长度、语言、重复信息、错误引用或模型路由时读。
- [历史工具、全文读取与计数](.agents/memory/history-lookup.md) — 核对 read_chat_turn、read_tool_call、双模式回查、关键词搜索、PTC 父子编号或长返回时读。
- [上下文超窗与安全裁剪](.agents/memory/context-pressure.md) — 核对 128K 输出预算、主请求或压缩超窗、误归档和回查循环时读。
- [记忆有效性与跨实例写入](.agents/memory/memory-provenance.md) — 调查子代理或分叉继承、旧记忆回退、重启恢复、迟到写入、详情缺失或摘要整份重复时读。
- [桌面端挂载、设置与压缩页](.agents/memory/desktop-runtime.md) — 核对 Essence 改名、安装或重载、隐藏预设仍被默认选中、双预设切换与默认工具名、普通与分叉子代理的预设、输入框 Token 用量合并压缩与插槽覆盖、Windows Git Bash 缓存、压缩页发送上下文视图、重复接管或压缩入口消失时读。
- [本机 SDK 验证与版本边界](.agents/memory/sdk-verification.md) — 运行隔离回归、复核云端结论、排查 DSH_HOME 隔离、Windows 测试目录或 DSH 升级兼容性时读。
- [OpenCode 版 Essence 定位与宿主陷阱](.agents/memory/opencode-essence.md) — 改动 opencode-essence、处理免费网关形态、多目录重复压缩、回退、子代理回送、工具/图片超窗、fork 继承或排查 OpenCode 会话时读。
<!-- memory-index:end -->

<!-- memory-rules:start -->
## Project Memory

- **Read first.** Before planning, diagnosing, reviewing or editing, and on major topic changes, scan the index above. Read relevant cards and directly useful `[[wikilinks]]` even if nothing needs saving. Reuse current context and verify changeable facts before relying on them.
- **Capture proactively.** Invoke `auto-memory` for durable corrections or preferences (including those implied by questions, choices or repeated behavior), important decisions, verified non-obvious lessons or evidence invalidating a memory. No request to remember is needed.
- **Check milestones.** After a major resolution or phase, consider what would be costly to lose. Invoke `auto-memory` only for a credible new or changed lesson.
- **Review on request.** Run `session-memory-distill` only when explicitly requested. Suggest it at most once if an unusually complex session leaves multiple topics needing reconciliation.
- **Respect permissions.** Defer unauthorized writes in conversation only. Recheck when authorization covers them. At the end of a read-only topic, mention an important unsaved insight at most once if it risks being lost. Avoid duplicate reminders.
<!-- memory-rules:end -->

## Slim 问题判断与修复优先级

评审和排查时，先判断问题对正常使用 Slim 的用户有什么实际影响。测试能复现某个故障，不能据此推断它在真实使用中很常见。是否值得修、是否阻塞交付，要综合考虑触发概率、影响范围、恢复难度、修复成本和引入回归的风险。

- **先确认触发路径和责任。** 说明用户做了什么、实际会遇到什么。对照同版本 DSH 和原生 PTC，区分宿主行为、Slim 新增或放大的影响、外部服务限制及开发环境问题。模拟中能强制触发的操作，先确认正常界面或插件流程能否触发。
- **优先保护对话和记忆。** 重点关注正常对话中断、记忆悄悄停止更新、旧状态覆盖新记忆、撤回内容重新出现，以及一次失败持续拖累后续轮次。即使概率低，涉及数据丢失、隐私或难以恢复的后果也值得单独核实。区分原始对话、当前记忆和压缩页记录各自受到了什么影响。
- **极限场景以安全失败为目标。** 对超大输入、窗口耗尽等情况，优先让用户看懂失败原因、影响和恢复办法，保留有效数据，避免无效重试或反复阻塞后续正常对话。做到这些通常已经足够。只有实际使用证明收益明显时，才考虑增加更复杂的自动恢复逻辑。
- **按实际收益取舍。** 罕见配置错误、特定机器的测试环境差异、短暂显示瑕疵和极窄的数值边界，若影响轻微且容易恢复，通常可暂缓。常用操作出错时，一条能指导下一步的明确提示可能就够了。
- **报告要给出判断。** 区分实际观察、受控复现和未证实风险，说明复现依赖的特殊条件。合并同一根因引起的多个现象，分清必须修、值得顺手改和可以暂缓。核心路径已验证、剩余影响可接受时，明确建议收尾。
