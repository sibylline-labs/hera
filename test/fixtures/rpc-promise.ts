/**
 * An un-awaited Workers RPC call as workerd answers it: a callable proxy that has every property,
 * so `Effect.isEffect` is true for it, and that is no `Promise` instance.
 */
export function rpcPromise<A>(settled: Promise<A>): Promise<A> {
  const answer: unknown = new Proxy(() => undefined, {
    has: () => true,
    get: (_, key) => (key === "then" ? settled.then.bind(settled) : answer),
    apply: () => answer,
  })
  return answer as Promise<A>
}
