export type ScoreRateEvent =
  | { type: 'spacing'; waitMs: number }
  | { type: 'rate-limit'; waitMs: number; retry: number; maxRetries: number }

type GateOptions = {
  minIntervalMs: number
  rateLimitBackoffMs: number[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export class ScoreGatePauseError extends Error {
  constructor() {
    super('积分任务已请求暂停')
    this.name = 'ScoreGatePauseError'
  }
}

/**
 * Serializes every score-send write made by this server. The upstream can rate
 * limit by account, token, or public egress IP, so per-account serialization is
 * insufficient when several accounts run together.
 */
export class ScoreSubmissionGate {
  private tail: Promise<void> = Promise.resolve()
  private nextAllowedAt = 0
  private cooldownUntil = 0
  private lastSubmittedAt: number | null = null
  private minIntervalMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly usesCustomSleep: boolean

  constructor(private readonly options: GateOptions) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs)
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.usesCustomSleep = !!options.sleep
  }

  setMinIntervalMs(value: number) {
    if (!Number.isFinite(value) || value < 0) throw new Error('积分任务最小间隔无效')
    this.minIntervalMs = value
    this.nextAllowedAt = Math.max(this.cooldownUntil, this.lastSubmittedAt === null ? 0 : this.lastSubmittedAt + value)
  }

  deferFor(ms: number) {
    this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + ms)
    this.nextAllowedAt = Math.max(this.nextAllowedAt, this.cooldownUntil)
  }

  private wait(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (ms <= 0) return Promise.resolve(!signal?.aborted)
    if (!signal) return this.sleep(ms).then(() => true)
    if (signal.aborted) return Promise.resolve(false)

    // Tests can inject a virtual clock. Production uses a cancellable timer so
    // a manual pause does not leave a 10/30 minute timeout alive in the process.
    if (this.usesCustomSleep) return this.sleep(ms).then(() => !signal.aborted)

    return new Promise(resolve => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve(true)
      }, ms)
      const onAbort = () => {
        clearTimeout(timer)
        resolve(false)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  run<T extends { code?: number }>(
    send: () => Promise<T>,
    onEvent: (event: ScoreRateEvent) => void,
    initialDelayMs = 0,
    signal?: AbortSignal
  ): Promise<T> {
    const notBefore = this.now() + Math.max(0, initialDelayMs)
    const waitForSpacing = async () => {
      while (true) {
        const spacingWait = Math.max(0, Math.max(this.nextAllowedAt, notBefore) - this.now())
        if (spacingWait <= 0) return true
        onEvent({ type: 'spacing', waitMs: spacingWait })
        if (!await this.wait(spacingWait, signal)) return false
      }
    }
    // A transport error does not establish that the write never reached upstream.
    const attempt = async () => {
      try { return await send() }
      finally {
        this.lastSubmittedAt = this.now()
        this.nextAllowedAt = Math.max(this.cooldownUntil, this.lastSubmittedAt + this.minIntervalMs)
      }
    }
    const execute = async () => {
      if (!await waitForSpacing()) throw new ScoreGatePauseError()

      if (signal?.aborted) throw new ScoreGatePauseError()

      let response = await attempt()

      for (let index = 0; response?.code === -98 && index < this.options.rateLimitBackoffMs.length; index++) {
        // Once the write has reached upstream, return its real result when a
        // pause arrives. The caller can persist the rate-limit cooldown without
        // retrying or losing an already accepted response.
        if (signal?.aborted) {
          this.deferFor(this.options.rateLimitBackoffMs[index])
          return response
        }
        const cooldownWait = Math.max(
          this.options.rateLimitBackoffMs[index],
          this.nextAllowedAt - this.now()
        )
        onEvent({
          type: 'rate-limit',
          waitMs: cooldownWait,
          retry: index + 1,
          maxRetries: this.options.rateLimitBackoffMs.length
        })
        if (!await this.wait(cooldownWait, signal)) {
          this.deferFor(cooldownWait)
          return response
        }
        if (!await waitForSpacing() || signal?.aborted) return response
        response = await attempt()
      }

      return response
    }

    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}
