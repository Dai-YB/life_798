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
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly usesCustomSleep: boolean

  constructor(private readonly options: GateOptions) {
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.usesCustomSleep = !!options.sleep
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
    const execute = async () => {
      const spacingWait = Math.max(0, Math.max(this.nextAllowedAt, notBefore) - this.now())
      if (spacingWait > 0) {
        onEvent({ type: 'spacing', waitMs: spacingWait })
        if (!await this.wait(spacingWait, signal)) throw new ScoreGatePauseError()
      }

      if (signal?.aborted) throw new ScoreGatePauseError()

      let response = await send()
      this.nextAllowedAt = this.now() + this.options.minIntervalMs

      for (let index = 0; response?.code === -98 && index < this.options.rateLimitBackoffMs.length; index++) {
        // Once the write has reached upstream, return its real result when a
        // pause arrives. The caller can persist the rate-limit cooldown without
        // retrying or losing an already accepted response.
        if (signal?.aborted) {
          this.nextAllowedAt = Math.max(this.nextAllowedAt, this.now() + this.options.rateLimitBackoffMs[index])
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
          this.nextAllowedAt = Math.max(this.nextAllowedAt, this.now() + cooldownWait)
          return response
        }
        response = await send()
        this.nextAllowedAt = this.now() + this.options.minIntervalMs
      }

      return response
    }

    const result = this.tail.then(execute, execute)
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }
}
