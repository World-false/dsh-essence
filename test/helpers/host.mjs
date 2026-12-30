import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const installDir = process.env.DSH_INSTALL_DIR
  || 'I:/DeepSeek Harness Desktop/resources/app.asar/dsh'
// DSH_INSTALL_DIR is the @deepseek-ai/dsh package directory in a running
// profile, but the raw dsh root in a manual test invocation. Resolve both.
const PKG_DIRS = installDir.replaceAll('\\', '/').endsWith('/@deepseek-ai/dsh')
  ? [join(installDir, 'node_modules', '@deepseek-ai'), join(dirname(dirname(installDir)), '@deepseek-ai')]
  : [join(installDir, 'node_modules', '@deepseek-ai')]

export async function loadPackage(name) {
  const tried = []
  for (const dir of PKG_DIRS) {
    const entry = join(dir, name, 'lib', 'index.js')
    tried.push(entry)
    if (existsSync(entry)) return import(pathToFileURL(entry).href)
  }
  throw new Error(
    `DSH package "${name}" not found under DSH_INSTALL_DIR: ${installDir}\n`
    + `Tried:\n${tried.map(p => `  ${p}`).join('\n')}\n`
    + 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh directory (or its parent with node_modules/@deepseek-ai).',
  )
}

const tempDirectories = []
process.on('exit', () => {
  for (const dir of tempDirectories) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch {
      // Best-effort cleanup at process exit; never mask test results.
    }
  }
})

/** A test temp directory removed after all tests and host teardown in this process. */
export function tempDir(_t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirectories.push(dir)
  return dir
}

export function textChunks(text, kind = 'stop') {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
    { type: 'finish', reason: { kind } },
  ]
}

export function toolCallChunks(calls) {
  const chunks = []
  calls.forEach((call, index) => {
    const id = call.id ?? `call-${index + 1}`
    const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } })
  })
  chunks.push({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

export function assistantWithTextAndToolChunks(text, calls, opts = {}) {
  // A reasoning block, visible text, then tool calls. Used for interim reports.
  let index = 0
  const chunks = []
  if (opts.reasoning) {
    chunks.push({ type: 'block-start', index, blockType: 'reasoning' })
    chunks.push({ type: 'reasoning-delta', index, text: opts.reasoning })
    chunks.push({ type: 'block-end', index, block: { type: 'reasoning', text: opts.reasoning } })
    index += 1
  }
  if (text) {
    chunks.push({ type: 'block-start', index, blockType: 'text' })
    chunks.push({ type: 'text-delta', index, text })
    chunks.push({ type: 'block-end', index, block: { type: 'text', text } })
    index += 1
  }
  calls.forEach((call, n) => {
    const id = call.id ?? `call-${opts.turn ?? 'x'}-${n + 1}`
    const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {})
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({ type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: args })
    chunks.push({ type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: args } })
    index += 1
  })
  chunks.push({ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } })
  chunks.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  return chunks
}

/**
 * Create the small real Cordis Host used by the acceptance tests. The fake
 * adapter is the ONLY non-real model component: every request asserted by the
 * tests is the exact GenerateOptions received at its stream boundary.
 */
export async function createHost({ handler, slim = true, slimConfig = {}, extraTools = [], modelContext, withCommands = true, includeRuntimeContext = false, sessionRoot } = {}) {
  const { Context } = await loadPackage('cordis')
  const llmMod = await loadPackage('dsh-llm')
  const { createUserMessage, LlmAdapter } = llmMod
  const SessionStore = (await loadPackage('dsh-session-store')).default
  const PersistedSessionDataService = (await loadPackage('dsh-session-data-persisted')).default
  const SessionProjectionRegistry = (await loadPackage('dsh-session-projection')).default
  const SystemPrompt = (await loadPackage('dsh-system-prompt')).default
  const toolsMod = await loadPackage('dsh-tools')
  const { defineTool } = toolsMod
  const ToolsService = toolsMod.default
  const NativeRegistry = await loadPackage('dsh-tool-registry-native')
  const AgentRegistry = (await loadPackage('dsh-agent')).default
  const AgentLoop = (await loadPackage('dsh-agent-loop')).default
  const timerMod = await loadPackage('cordis-plugin-timer')
  const CommandRuntime = withCommands ? (await loadPackage('dsh-commands')).default : undefined
  const slimModule = await import(new URL('../../src/index.js', import.meta.url).href)

  class ScriptedAdapter extends LlmAdapter {
    constructor() {
      super()
      this.calls = []
      this.handler = handler ?? (() => ({ kind: 'text', text: 'ok' }))
      this.pending = []
      this.modelContext = modelContext
    }

    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: model,
        ...(this.modelContext?.contextWindow ? { context: { contextWindow: this.modelContext.contextWindow } } : {}),
        ...(this.modelContext?.defaultMaxTokens ? { defaultMaxTokens: this.modelContext.defaultMaxTokens } : {}),
      }
    }

    async *stream(options) {
      this.calls.push(options)
      let spec
      if (options.purpose === 'compaction' && this.compressionHandler) {
        spec = await this.compressionHandler(options, this.calls.length)
      } else if (this.pending.length > 0) {
        spec = this.pending.shift()
      } else {
        spec = await this.handler(options, this.calls.length)
      }
      // Virtual memory tools are used for auto-compression; active /compact is plain text.
      // Wrap scripted plain-text memory outputs as a virtual write+finish so legacy
      // fixtures exercise the tool flow without per-test rewrites (rawText opts out).
      const hasMemoryTools = Array.isArray(options.tools) && options.tools.some(t => t?.name === 'finish_memory')
      if (hasMemoryTools && spec && !spec.rawText && (spec.kind === 'text' || (typeof spec.text === 'string' && !spec.chunks && spec.kind !== 'error' && spec.kind !== 'aborted' && spec.kind !== 'max-tokens'))) {
        const body = String(spec.text ?? '')
        spec = {
          ...spec,
          kind: 'tool-call',
          calls: [
            { id: `mock-write-${this.calls.length}`, name: 'write', args: { content: body } },
            { id: `mock-finish-${this.calls.length}`, name: 'finish_memory', args: {} },
          ],
        }
      }
      if (spec?.wait) await spec.wait
      if (spec?.hang) {
        await new Promise((_, reject) => {
          options.signal?.addEventListener('abort', () => reject(options.signal.reason ?? new Error('aborted')), { once: true })
        })
      }
      const chunks = spec?.chunks ?? (
        spec?.kind === 'error'
          ? [{ type: 'finish', reason: { kind: 'error', failure: spec.failure ?? { code: 'NETWORK', message: 'simulated failure' } } }]
          : spec?.kind === 'aborted'
            ? [{ type: 'finish', reason: { kind: 'aborted', failure: spec.failure ?? { code: 'ABORTED', message: 'aborted' } } }]
            : spec?.kind === 'max-tokens'
              ? textChunks(spec.text ?? '', 'max-tokens')
              : spec?.kind === 'tool-call'
                ? toolCallChunks(spec.calls ?? [spec.call])
                : textChunks(spec?.text ?? 'ok')
      )
      for (const chunk of chunks) {
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'aborted' } } }
          return
        }
        yield chunk
      }
    }
  }

  const adapter = new ScriptedAdapter()
  const ctx = new Context()
  await ctx.plugin(timerMod.default ?? timerMod)
  await ctx.plugin(llmMod.default)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {
    includeHarnessIdentity: false,
    includeRuntimeContext,
    personaPrefix: 'You are a test agent.',
  })
  await ctx.plugin(ToolsService)
  await ctx.plugin(NativeRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  if (sessionRoot) {
    const persistence = await loadPackage('dsh-session-persistence-jsonl')
    await ctx.plugin(persistence, { root: sessionRoot, compression: 'none' })
  }
  if (withCommands) await ctx.plugin(CommandRuntime)
  if (slim) await ctx.plugin(slimModule, slimConfig)

  const registered = []
  for (const tool of extraTools) {
    ctx.tools.register(defineTool(tool))
    registered.push(tool.name)
  }
  ctx.llm.registerAdapter(['fake'], adapter)

  const followup = (agent, text, source = { kind: 'user' }) => {
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source }))
  }

  return {
    ctx,
    adapter,
    followup,
    createUserMessage,
    defineTool,
    async dispose() {
      await ctx.fiber.dispose()
    },
    /** Wait until the Slim sidecar really contains a committed memory for this session. */
    async waitMemory(sessionId, expected = true) {
      const predicate = typeof expected === 'function'
        ? expected
        : Number.isInteger(expected)
          ? memory => memory?.coversThroughTurn === expected
          : memory => Boolean(memory)
      const { SlimStore } = await import('../../src/store.js')
      const store = new SlimStore(slimConfig.storageDir)
      const started = Date.now()
      while (Date.now() - started < 5000) {
        const memory = store.load(sessionId)?.memory
        if (predicate(memory) && derivedMemoryTurn(ctx, sessionId) === memory?.coversThroughTurn) {
          return memory
        }
        await new Promise(resolveWait => setTimeout(resolveWait, 10))
      }
      throw new Error(`memory commit did not reach the expected state for ${sessionId}`)
    },
  }
}

/** Which memory turn the real derived context currently contains (undefined when absent). */
function derivedMemoryTurn(ctx, sessionId) {
  const session = ctx.agents.get(sessionId)?.session
  if (!session) return undefined
  const text = session.deriveMessages()
    .flatMap(message => message.content ?? [])
    .map(block => block.text ?? '')
    .join('\n')
  return Number(/\[Slim 补充记忆 · 更新至第 (\d+) 轮\]/.exec(text)?.[1])
}
