import { HeraError } from "../../core/errors/index.js"
import type { RequestId } from "../../core/schema/index.js"

/** What a guarded `fetch` answers for a defect: a fixed `503 internal_unavailable` problem+json. */
export function unavailableResponse(requestId: RequestId): Response {
  return HeraError.toResponse(
    new HeraError({ code: "internal_unavailable", httpStatus: 503, publicMessage: "Internal service unavailable", requestId })
  )
}
