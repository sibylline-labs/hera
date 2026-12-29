/**
 * Pure zero-overhead descriptor, SRN, and phantom-brand primitives for `@sibylline-labs/hera/v1`.
 *
 * Imports zero `effect` runtime code, zero `src/server/**` modules, and zero ambient runtime types,
 * so browser and Worker bundles importing descriptor primitives pay zero runtime/bundle weight.
 */

export * from "./srn.js"
export * from "./srn-helpers.js"
export * from "./types.js"
export * from "./object.js"
export * from "./envelope.js"
export * from "./boundary-types.js"
export * from "./descriptors.js"
