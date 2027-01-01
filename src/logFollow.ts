import { appendLogText, LOG_TEXT_MAX_CHARS } from './insight'

export const FOLLOW_INTERVAL_MS = 3000
export const FOLLOW_MAX_DELAY_MS = 30000

export type LogChunk = {
  text: string
  textSize: number
  serverSize?: number
  cut?: boolean
  skipped?: boolean
  hasMore: boolean
  building: boolean
  result: string | null
  buildNumber: number
}

export type FollowView = {
  text: string
  cut: boolean
  skipped: boolean
  building: boolean
  result: string | null
  buildNumber: number
  error: string | null
  loading: boolean
}

export type FollowDeps = {
  // `start` undefined = first load (tail of the log).
  fetchChunk: (start: number | undefined, signal: AbortSignal) => Promise<LogChunk>
  isVisible: () => boolean
  onChange: (view: FollowView) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

// Follows one build's log. One instance per open log: a closed instance never changes again.
export class LogFollower {
  private offset: number | undefined = undefined
  private text = ''
  private cut = false
  private skipped = false
  private building = true
  private result: string | null = null
  private buildNumber = 0
  private error: string | null = null
  private failures = 0
  private inFlight = false
  private closed = false
  private finished = false
  private timer: unknown = null
  private readonly controller = new AbortController()
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly deps: FollowDeps) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimer = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>))
  }

  start(): void {
    void this.poll()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.controller.abort()
    this.stopTimer()
  }

  // Call when the panel is shown again. Idempotent.
  resumeIfVisible(): void {
    if (this.closed || this.finished || this.inFlight || this.timer !== null) return
    if (!this.deps.isVisible()) return
    this.schedule(0)
  }

  get isClosed(): boolean {
    return this.closed
  }

  private poll(): Promise<void> {
    if (this.closed || this.finished || this.inFlight) return Promise.resolve()
    if (!this.deps.isVisible()) return Promise.resolve()
    this.inFlight = true
    return this.deps
      .fetchChunk(this.offset, this.controller.signal)
      .then(
        (chunk) => {
          if (this.closed) return
          this.inFlight = false
          this.apply(chunk)
        },
        (err: unknown) => {
          if (this.closed) return
          this.inFlight = false
          this.failures += 1
          this.error = err instanceof Error ? err.message : String(err)
          this.emit()
          this.schedule(Math.min(FOLLOW_INTERVAL_MS * 2 ** this.failures, FOLLOW_MAX_DELAY_MS))
        }
      )
  }

  private apply(chunk: LogChunk): void {
    this.failures = 0
    this.error = null
    this.building = chunk.building
    this.result = chunk.result
    this.buildNumber = chunk.buildNumber

    // The log got shorter than what we hold: start over from the tail.
    if (chunk.serverSize !== undefined && this.offset !== undefined && chunk.serverSize < this.offset) {
      this.offset = undefined
      this.text = ''
      this.cut = false
      this.skipped = false
      this.emit()
      this.schedule(0)
      return
    }

    const next = appendLogText(this.text, chunk.text, LOG_TEXT_MAX_CHARS)
    this.text = next.text
    this.cut = this.cut || Boolean(chunk.cut) || next.cut
    this.skipped = this.skipped || Boolean(chunk.skipped)
    this.offset = chunk.textSize
    this.emit()

    if (this.building) {
      this.schedule(FOLLOW_INTERVAL_MS)
    } else {
      this.finished = true
      this.stopTimer()
    }
  }

  private schedule(ms: number): void {
    this.stopTimer()
    this.timer = this.setTimer(() => {
      this.timer = null
      void this.poll()
    }, ms)
  }

  private stopTimer(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  private emit(): void {
    this.deps.onChange({
      text: this.text,
      cut: this.cut,
      skipped: this.skipped,
      building: this.building,
      result: this.result,
      buildNumber: this.buildNumber,
      error: this.error,
      loading: this.offset === undefined && this.error === null
    })
  }
}
