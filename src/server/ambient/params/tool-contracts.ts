import * as Schema from "effect/Schema"
import type { HeraAmbientParamsDefinition } from "./types.js"

/**
 * The two tools an agent host can offer over a set of settings: names, descriptions and input
 * schemas, with no handler and no host type. The host adds the handler, and takes the scope, its
 * trust and the actor from the conversation it is in, never from the model's input.
 */
export function paramsToolContracts<K extends string>(params: Pick<HeraAmbientParamsDefinition<K>, "specs">) {
  const keys = Object.keys(params.specs) as Array<K>
  const key = Schema.Literals(keys)
  const listed = keys.map((name) => {
    const { min, max, description } = params.specs[name]
    return `${name} (${min} to ${max}): ${description}`
  })
  return {
    getSettings: {
      name: "get_settings",
      description: "Read the control settings in force in this conversation, or only the one named by key.",
      input: Schema.Struct({ key: Schema.optionalKey(key) }),
    },
    setSetting: {
      name: "set_setting",
      description: [
        "Set one control setting of this conversation when someone asks for it. The value is held to the setting's range.",
        ...listed,
      ].join("\n"),
      input: Schema.Struct({
        key,
        value: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
      }),
    },
  } as const
}
