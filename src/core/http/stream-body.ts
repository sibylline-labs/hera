export interface LiveBodyOptions {
  /** The exchange's one controller. Aborting it ends the body with the abort reason. */
  readonly controller: AbortController
  readonly idleTimeoutMs: number
  /** The error of an upstream that sent nothing for `idleTimeoutMs`. */
  readonly onIdle: () => unknown
  /** The error of a transport that failed part-way. */
  readonly onFailure: (cause: unknown) => unknown
  /** Runs once, when the body has ended in any way. */
  readonly onEnd: () => void
}

/**
 * `body`, passed on chunk by chunk as the reader asks. The idle timer runs only while a read waits,
 * so a slow reader never trips it. The first ending wins: the body closes, fails, goes idle, is
 * cancelled, or `controller` aborts. Every ending but a clean close aborts `controller`, which
 * drops the connection.
 */
export function liveBody(body: ReadableStream<Uint8Array>, options: LiveBodyOptions): ReadableStream<Uint8Array> {
  const { controller, idleTimeoutMs } = options
  const { signal } = controller
  const reader = body.getReader()
  let ended = false
  let onAbort: (() => void) | undefined

  /** Whether this call is the one that ended the body. */
  const end = (): boolean => {
    if (ended) return false
    ended = true
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
    options.onEnd()
    return true
  }
  /** Not awaited: an upstream whose own `cancel` never settles must not hold the reader. */
  const drop = (reason: unknown): void => {
    if (!signal.aborted) controller.abort(reason)
    void reader.cancel(reason).catch(() => {})
  }

  return new ReadableStream<Uint8Array>(
    {
      start(out) {
        onAbort = () => {
          if (!end()) return
          out.error(signal.reason)
          drop(signal.reason)
        }
        if (signal.aborted) onAbort()
        else signal.addEventListener("abort", onAbort, { once: true })
      },
      async pull(out) {
        const timer = setTimeout(() => controller.abort(options.onIdle()), idleTimeoutMs)
        try {
          let next = await reader.read()
          // A pull that enqueues nothing is not asked again.
          while (!next.done && next.value.byteLength === 0) next = await reader.read()
          if (ended) return
          if (!next.done) return out.enqueue(next.value)
          end()
          out.close()
        } catch (cause) {
          if (!end()) return
          const error = options.onFailure(cause)
          out.error(error)
          drop(error)
        } finally {
          clearTimeout(timer)
        }
      },
      cancel(reason) {
        if (end()) drop(reason)
      },
    },
    { highWaterMark: 0 }
  )
}
