import { HeraOutbox, type OutboxQueueBinding } from "../src/index"

/** A Workers `Queue` is a sink binding as it is, with `env` typed; checked by `tsc`, never run. */
interface Env {
  readonly Q: Queue
}
declare const env: Env

export const direct: OutboxQueueBinding = env.Q
export const annotated = HeraOutbox.queueSink({ binding: (e: Env) => e.Q })
export const applied = HeraOutbox.queueSink<Env>({ binding: (e) => e.Q })
export const value = HeraOutbox.queueSink({ binding: env.Q })
export const untyped = HeraOutbox.queueSink({ binding: (e) => (e as Env).Q })
