export type ScoreRateEvent =
  | { type: 'spacing'; waitMs: number }
  | { type: 'rate-limit'; waitMs: number; retry: number; maxRetries: number }

type GateOptions = {
  minIntervalMs: number
  rateLimitBackoffMs: number[]
  now?: () => number
  sleep?: (ms: number) => Promise<void>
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

  constructor(private readonly options: GateOptions) {
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  }

  run<T extends { code?: number }>(
    send: () => Promise<T>,
    onEvent: (event: ScoreRateEvent) => void,
    initialDelayMs = 0
  ): Promise<T> {
    const notBefore = this.now() + Math.max(0, initialDelayMs)
    const execute = async () => {
      const spacingWait = Math.max(0, Math.max(this.nextAllowedAt, notBefore) - this.now())
      if (spacingWait > 0) {
        onEvent({ type: 'spacing', waitMs: spacingWait })
        await this.sleep(spacingWait)
      }

      let response = await send()
      this.nextAllowedAt = this.now() + this.options.minIntervalMs

      for (let index = 0; response?.code === -98 && index < this.options.rateLimitBackoffMs.length; index++) {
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
        await this.sleep(cooldownWait)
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
