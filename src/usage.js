// Pure token-usage bucket helpers shared by compression recording, history
// summarization, and the usage-pill merge math.
//
// Bucket口径与宿主保持一致（核对自 app.asar 内 dsh-llm 的 TokenUsage 类型与
// dsh-token-meter 的 usage-projection）：
// - inputTokens 是「未缓存输入」 alone；cacheReadTokens / cacheWriteTokens 是
//   与之互斥（disjoint）的独立 bucket，billed input = 三者之和。
// - 宿主按会话投影取每次流的最后一个 usage chunk（lastAssistantStreamChunk），
//   不是累加；同一 chunk 也只出现一次（适配器在结束时yield一个usage）。
//   本插件采集压缩用量时同样按「每个 stream 只取最后一个 usage chunk」
//   处理，跨 stream 再累加。

export function safeTokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

export function zeroUsageBuckets() {
  return { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
}

/** Normalize a raw provider `usage` object ({inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}) into disjoint buckets. */
export function bucketsFromProviderUsage(usage) {
  if (!usage || typeof usage !== 'object') return zeroUsageBuckets()
  return {
    uncachedInputTokens: safeTokenCount(usage.inputTokens),
    cacheReadTokens: safeTokenCount(usage.cacheReadTokens),
    cacheWriteTokens: safeTokenCount(usage.cacheWriteTokens),
    outputTokens: safeTokenCount(usage.outputTokens),
  }
}

/**
 * Buckets contributed by one persisted compression history record (or one
 * usage-ledger event). Legacy records predate cacheWriteTokens and may hold
 * null/missing/invalid fields; every missing or invalid bucket counts as 0,
 * never NaN or a negative number.
 */
export function bucketsFromRecord(record) {
  if (!record || typeof record !== 'object') return zeroUsageBuckets()
  return {
    uncachedInputTokens: safeTokenCount(record.uncachedInputTokens ?? record.inputTokens),
    cacheReadTokens: safeTokenCount(record.cacheReadTokens),
    cacheWriteTokens: safeTokenCount(record.cacheWriteTokens),
    outputTokens: safeTokenCount(record.outputTokens),
  }
}

export function addUsageBuckets(left, right) {
  const a = bucketsFromRecord(left)
  const b = bucketsFromRecord(right)
  return {
    uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  }
}

/** Billed (prompt-side) input: the three disjoint prompt buckets. */
export function billedInputTokens(buckets) {
  const b = bucketsFromRecord(buckets)
  return b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens
}

/** Total billed tokens: billed input plus output. */
export function totalUsageTokens(buckets) {
  return billedInputTokens(buckets) + safeTokenCount(buckets?.outputTokens)
}

/**
 * Session-wide compression usage: sum over every persisted compression
 * record plus every usage-ledger event (preview generations that were
 * discarded or left unselected at commit).
 */
export function summarizeCompressionUsage(records = [], usageEvents = []) {
  let totals = zeroUsageBuckets()
  for (const record of Array.isArray(records) ? records : []) {
    totals = addUsageBuckets(totals, record)
  }
  for (const event of Array.isArray(usageEvents) ? usageEvents : []) {
    totals = addUsageBuckets(totals, event)
  }
  return { ...totals, totalTokens: totalUsageTokens(totals) }
}

/** Merge a main-conversation usage projection with compression buckets, bucket by bucket. */
export function mergeTokenUsage(mainUsage, compressionBuckets) {
  return addUsageBuckets(mainUsage ?? zeroUsageBuckets(), compressionBuckets ?? zeroUsageBuckets())
}

// --- Cache-hit percent -------------------------------------------------------
// Faithful port of the host's formatCacheHitPercent (decimalPlaces = 0, as
// used by UsagePill): never round a partial hit up to a false 100%.

function roundedPercentUnits(cacheReadTokens, denominator) {
  // decimalPlaces = 0: one unit is one percent, scale = 100.
  const scale = 100
  const doubledScale = scale * 2
  const denominatorQuotient = Math.floor(denominator / doubledScale)
  const denominatorRemainder = denominator % doubledScale
  let lower = 0
  let upper = scale
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2)
    const factor = candidate * 2 - 1
    const threshold = factor * denominatorQuotient
      + Math.ceil(factor * denominatorRemainder / doubledScale)
    if (cacheReadTokens >= threshold) lower = candidate
    else upper = candidate - 1
  }
  return lower
}

/**
 * Display-ready cache-hit share text (without %), or null when there was no
 * billed prompt input. Mirrors the host UsagePill cacheHitPercent exactly.
 */
export function cacheHitPercentText(buckets) {
  const b = bucketsFromRecord(buckets)
  const denominator = b.uncachedInputTokens + b.cacheReadTokens + b.cacheWriteTokens
  if (denominator === 0) return null
  const cacheReadTokens = b.cacheReadTokens
  const missedInputTokens = denominator - cacheReadTokens
  if (missedInputTokens === 0) return '100'
  if (roundedPercentUnits(cacheReadTokens, denominator) < 100) {
    return String(roundedPercentUnits(cacheReadTokens, denominator))
  }
  let distinguishingPlaces = 1
  let scaledDoubleGap = missedInputTokens * 200
  const denominatorTens = Math.floor(denominator / 10)
  while (scaledDoubleGap <= denominatorTens) {
    scaledDoubleGap *= 10
    distinguishingPlaces += 1
  }
  const denominatorOnes = denominator % 10
  let roundedLoss = 5
  for (let loss = 1; loss < 5; loss += 1) {
    const factor = loss * 2 + 1
    const threshold = factor * denominatorTens + Math.floor(factor * denominatorOnes / 10)
    if (scaledDoubleGap <= threshold) {
      roundedLoss = loss
      break
    }
  }
  return `99.${'9'.repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`
}
