// Compile-time closed world for `HeraHal.resolveNext`: a chooser cannot author a link, a URL or
// args, nor name a key outside the candidates. Checked by root `tsc --noEmit`.
import * as Effect from "effect/Effect"
import { HeraHal } from "../src/index.js"

const candidates = {
  publish: { verb: "widget publish", args: { id: "w1" } },
  show: { href: "/v1/widgets/w1" },
}

HeraHal.resolveNext({ candidates, fallback: "show", choose: () => Effect.succeed("publish" as const) })

// @ts-expect-error a link is not a key
HeraHal.resolveNext({ candidates, choose: () => Effect.succeed({ href: "https://evil.example" }) })

// @ts-expect-error a URL is not a key
HeraHal.resolveNext({ candidates, choose: () => Effect.succeed("https://evil.example" as const) })

// @ts-expect-error a key cannot bring its own args
HeraHal.resolveNext({ candidates, choose: () => Effect.succeed({ key: "publish", args: { id: "w2" } }) })

// @ts-expect-error the fallback is one of the candidates
HeraHal.resolveNext({ candidates, fallback: "delete", choose: () => Effect.succeed("publish" as const) })
