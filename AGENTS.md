# memory index
<!-- memory-index:start -->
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
