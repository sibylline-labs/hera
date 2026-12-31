import "@total-typescript/ts-reset"
import * as Schema from "effect/Schema"
import { HeraConfig } from "@sibylline-labs/hera/config"
import { HeraFlags } from "@sibylline-labs/hera/flags"
import { HeraHttp } from "@sibylline-labs/hera/http"
import { HeraRateLimit } from "@sibylline-labs/hera/core"
export * as core from "@sibylline-labs/hera/core"
export * as config from "@sibylline-labs/hera/config"
export * as positiveInt from "@sibylline-labs/hera/config/positive-int"
export * as context from "@sibylline-labs/hera/context"
export * as ctx from "@sibylline-labs/hera/ctx"
export * as error from "@sibylline-labs/hera/error"
export * as errors from "@sibylline-labs/hera/errors"
export * as fn from "@sibylline-labs/hera/fn"
export * as http from "@sibylline-labs/hera/http"
export * as logger from "@sibylline-labs/hera/logger"
export * as objectStore from "@sibylline-labs/hera/object-store"
export * as openApi from "@sibylline-labs/hera/openapi"
export * as routes from "@sibylline-labs/hera/routes"
export * as rpc from "@sibylline-labs/hera/rpc"
export * as schema from "@sibylline-labs/hera/schema"
export * as tui from "@sibylline-labs/hera/tui"
export * as v1Descriptors from "@sibylline-labs/hera/v1/descriptors"

// @ts-expect-error base is required on HeraManagedVariablesOptions
export const missingBaseManagedVariables = () => HeraConfig.managedVariables({ token: undefined })

// @ts-expect-error base is required on HeraOfrepOptions
export const missingBaseOfrep = () => HeraFlags.ofrep({ token: undefined })

export const optionalBaseOfrep = (base: string | undefined) => HeraFlags.ofrep({ token: undefined, base })

const HttpReplySchema = Schema.Struct({ ok: Schema.Boolean })
export function verifyHttpAllowRedirectTypes(): void {
  void HeraHttp.request({ url: "https://api.example.test/hop", redirect: "manual", allowRedirect: true })
  void HeraHttp.delete("https://api.example.test/hop", { redirect: "manual", allowRedirect: true })
  void HeraHttp.requestBytes({ url: "https://api.example.test/hop", redirect: "manual", allowRedirect: true })
  void HeraHttp.get("https://api.example.test/item", { redirect: "manual", schema: HttpReplySchema })
  // @ts-expect-error allowRedirect: true is disallowed when schema is provided on HeraHttp.get
  void HeraHttp.get("https://api.example.test/item", { redirect: "manual", allowRedirect: true, schema: HttpReplySchema })
  // @ts-expect-error allowRedirect: true is disallowed when schema is provided on HeraHttp.request
  void HeraHttp.request({ url: "https://api.example.test/item", redirect: "manual", allowRedirect: true, schema: HttpReplySchema })
}

// The core limiter members load without workers types; the two tenant/binding members stay on /server.
export const coreRateLimit = () => HeraRateLimit.memory({ capacity: 1, refillPerSecond: 1 })
// @ts-expect-error sqlStore is a /server member
export const coreSqlStore = () => HeraRateLimit.sqlStore
