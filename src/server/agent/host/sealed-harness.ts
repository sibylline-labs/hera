import type { SignalResult, SignalToken, TaskId } from "@earendil-works/pi-durable"
import { PiHarness } from "agents/harness/pi"
import { HeraSqlError } from "../../durable-object/types.js"

type AbortResult = Awaited<ReturnType<PiHarness["abortConversation"]>>
type AbortSession = { readonly session?: string; readonly operationId?: undefined }
type AbortOperation = { readonly session?: string; readonly operationId: string }

const PI_SEAL_REASON = "Storage is purging or disposed; refusing Pi access"

/** Refusal thrown when Pi or Lifecycle is accessed during/after `purgeStorage()` or after `dispose()`. */
export function makePiSealedError(operation: string): HeraSqlError {
  return new HeraSqlError({ operation, reason: PI_SEAL_REASON })
}

/** True when `error` is the purge/dispose seal refusal raised by `SealedPiHarness` or `Hera.agent`. */
export function isPiSealedError(error: unknown): boolean {
  return HeraSqlError.is(error) && (error as { readonly reason?: unknown }).reason === PI_SEAL_REASON
}

/**
 * `PiHarness` under the host's purge and dispose seal, with telemetry flush after each job dispatch:
 *  - once `dispose()` has been called or `isHostSealed()` (`isPurging() || isPurged()`) holds, every
 *    open, startup, job, harness method and `PiSession` / `PiSessions` operation fails closed with
 *    `HeraSqlError` instead of reopening `pi_*` tables;
 *  - `dispose()` marks the harness disposed synchronously, closes any active Pi instance, awaits any
 *    in-flight open or call, and closes again so nothing writes to SQLite after `beforePurge` returns;
 *  - `PiHarness.onJob` detaches active work and returns a heartbeat immediately, so job-return `afterJob()` is
 *    paired on the host with phase-settlement and idle-transition flushes before an eviction can drop the buffer.
 */
export class SealedPiHarness extends PiHarness {
  #disposed = false
  readonly #inFlight = new Set<Promise<unknown>>()

  constructor(
    options: ConstructorParameters<typeof PiHarness>[0],
    private readonly isHostSealed: () => boolean,
    private readonly afterJob: () => void
  ) {
    super({
      ...options,
      harness: async (context) => {
        this.assertOpen("pi.open")
        return options.harness(context)
      },
    })
  }

  isSealed(): boolean {
    return this.#disposed || this.isHostSealed()
  }

  assertOpen(operation: string): void {
    if (this.isSealed()) {
      throw makePiSealedError(operation)
    }
  }

  #guarded<A>(operation: string, fn: () => Promise<A>): Promise<A> {
    try {
      this.assertOpen(operation)
    } catch (err) {
      return Promise.reject(err)
    }
    const task = fn()
    const tracked = task.then(
      () => undefined,
      () => undefined
    )
    this.#inFlight.add(tracked)
    void tracked.finally(() => {
      this.#inFlight.delete(tracked)
    })
    return task
  }

  override onStart(context: Parameters<PiHarness["onStart"]>[0]): ReturnType<PiHarness["onStart"]> {
    return this.#guarded("pi.onStart", () => super.onStart(context))
  }

  override async onJob(context: Parameters<PiHarness["onJob"]>[0]): ReturnType<PiHarness["onJob"]> {
    if (this.isSealed()) return undefined
    try {
      return await this.#guarded("pi.onJob", () => super.onJob(context))
    } catch (err) {
      if (this.isSealed() && isPiSealedError(err)) return undefined
      throw err
    } finally {
      this.afterJob()
    }
  }

  override onJobError(
    context: Parameters<PiHarness["onJobError"]>[0],
    error: unknown
  ): ReturnType<PiHarness["onJobError"]> {
    if (this.isSealed()) return undefined
    return super.onJobError(context, error)
  }

  override async dispose(): Promise<void> {
    this.#disposed = true
    await super.dispose()
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight])
      await super.dispose()
    }
  }

  override prompt(...args: Parameters<PiHarness["prompt"]>): ReturnType<PiHarness["prompt"]> {
    return this.#guarded("pi.prompt", () => super.prompt(...args))
  }

  override submit(...args: Parameters<PiHarness["submit"]>): ReturnType<PiHarness["submit"]> {
    return this.#guarded("pi.submit", () => super.submit(...args))
  }

  override abort(options?: AbortSession): Promise<AbortResult>
  override abort(options: AbortOperation): Promise<boolean>
  override abort(options: AbortSession | AbortOperation): Promise<AbortResult | boolean>
  override abort(options?: AbortSession | AbortOperation): Promise<AbortResult | boolean> {
    return this.#guarded("pi.abort", (): Promise<AbortResult | boolean> =>
      options === undefined || options.operationId === undefined ? super.abort(options) : super.abort(options)
    )
  }

  override continue(...args: Parameters<PiHarness["continue"]>): ReturnType<PiHarness["continue"]> {
    return this.#guarded("pi.continue", () => super.continue(...args))
  }

  override root(...args: Parameters<PiHarness["root"]>): ReturnType<PiHarness["root"]> {
    return this.#guarded("pi.root", () => super.root(...args))
  }

  override signal<T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T): Promise<SignalResult> {
    return this.#guarded("pi.signal", () => super.signal(taskId, token, key, value))
  }

  override wait(...args: Parameters<PiHarness["wait"]>): ReturnType<PiHarness["wait"]> {
    return this.#guarded("pi.wait", () => super.wait(...args))
  }

  override messages(...args: Parameters<PiHarness["messages"]>): ReturnType<PiHarness["messages"]> {
    return this.#guarded("pi.messages", () => super.messages(...args))
  }

  override pending(...args: Parameters<PiHarness["pending"]>): ReturnType<PiHarness["pending"]> {
    return this.#guarded("pi.pending", () => super.pending(...args))
  }

  override pi(): ReturnType<PiHarness["pi"]> {
    return this.#guarded("pi", () => super.pi())
  }

  override conversation(...args: Parameters<PiHarness["conversation"]>): ReturnType<PiHarness["conversation"]> {
    return this.#guarded("pi.conversation", () => super.conversation(...args))
  }

  override storage(): ReturnType<PiHarness["storage"]> {
    return this.#guarded("pi.storage", () => super.storage())
  }

  override enqueue(...args: Parameters<PiHarness["enqueue"]>): ReturnType<PiHarness["enqueue"]> {
    return this.#guarded("pi.enqueue", () => super.enqueue(...args))
  }

  override enqueueContinue(...args: Parameters<PiHarness["enqueueContinue"]>): ReturnType<PiHarness["enqueueContinue"]> {
    return this.#guarded("pi.enqueueContinue", () => super.enqueueContinue(...args))
  }

  override abortConversation(...args: Parameters<PiHarness["abortConversation"]>): ReturnType<PiHarness["abortConversation"]> {
    return this.#guarded("pi.abortConversation", () => super.abortConversation(...args))
  }

  override resetConversation(...args: Parameters<PiHarness["resetConversation"]>): ReturnType<PiHarness["resetConversation"]> {
    return this.#guarded("pi.resetConversation", () => super.resetConversation(...args))
  }

  override withdraw(...args: Parameters<PiHarness["withdraw"]>): ReturnType<PiHarness["withdraw"]> {
    return this.#guarded("pi.withdraw", () => super.withdraw(...args))
  }

  override settled(...args: Parameters<PiHarness["settled"]>): ReturnType<PiHarness["settled"]> {
    return this.#guarded("pi.settled", () => super.settled(...args))
  }
}
