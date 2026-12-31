/**
 * 3-state Eris secret & config readers (`HeraConfig`).
 */

import {
  TRAILING_LINE_ENDING,
  isInvalid,
  isUnconfigured,
  isValid,
  layer,
  match,
  stripTrailingNewline,
  unwrap,
} from "./env-reader.js";
import { dialReaders, dials } from "./dials.js";
import { hexKey } from "./hex-key.js";
import { Keyring, keyring } from "./keyring.js";
import { managedVariables } from "./managed-variables.js";
import { positiveInt, positiveSecondsMs } from "./positive-int.js";
import { secret } from "./secret.js";
import { HeraConfigError, HeraEnv } from "./types.js";

export * from "./types.js";
export * from "./env-reader.js";
export * from "./secret.js";
export * from "./hex-key.js";
export * from "./keyring.js";
export * from "./primitives.js";
export type { HeraSourceOutage, HeraStaleRead } from "./last-good.js";
export * from "./managed-variables.js";
export * from "./dials.js";
export * from "./positive-int.js";

/**
 * `HeraConfig` namespace: 3-state secret, hex-key and keyring readers, managed variables, dials and
 * plain whole-number values.
 */
export const HeraConfig = {
  TRAILING_LINE_ENDING,
  stripTrailingNewline,
  HeraEnv,
  HeraConfigError,
  Keyring,
  secret,
  managedVariables,
  dials,
  dialReaders,
  positiveInt,
  positiveSecondsMs,
  hexKey,
  keyring,
  isUnconfigured,
  isInvalid,
  isValid,
  unwrap,
  match,
  layer,
} as const;
