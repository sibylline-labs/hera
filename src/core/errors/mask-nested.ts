import * as Redacted from "effect/Redacted"
import {
  isNestedSecretName,
  REDACTED_FIELD,
  setOwn,
  TRUNCATED_FIELD,
  UNREADABLE_FIELD,
} from "./field-rules.js"

/** How far below `fields` a container may lie, and how many members are read in all. */
const MAX_DEPTH = 200
const MAX_MEMBERS = 100_000

type ContainerKind = "array" | "map" | "set" | "record" | "error"

/** One container reachable from an error's `fields`, and what was read from it. */
interface ContainerNode {
  readonly value: object
  readonly kind: ContainerKind
  readonly depth: number
  /** Index, `Map` key or property name, and the member under it or the marker in its place. */
  readonly members: Array<readonly [name: unknown, member: unknown]>
  readonly holders: Array<ContainerNode>
  length: number
  scanned: boolean
  /** Some container holds it, as opposed to it only being what a `toJSON()` answered. */
  held: boolean
  viewAsked: boolean
  view?: { readonly answer: unknown }
  /** Takes the place of a container that cannot be read or is too large. */
  marker?: string
  mustCopy: boolean
  copy?: object
}

/** The kind of a container, or `undefined` for a value that is passed on as it is. */
function containerKind(value: object): ContainerKind | undefined {
  if (Redacted.isRedacted(value) || ArrayBuffer.isView(value)) {
    return undefined
  }
  if (value instanceof Error) {
    return "error"
  }
  if (Array.isArray(value)) {
    return "array"
  }
  if (value instanceof Map) {
    return "map"
  }
  return value instanceof Set ? "set" : "record"
}

function makeNode(value: object, kind: ContainerKind, depth: number): ContainerNode {
  return {
    value,
    kind,
    depth,
    members: [],
    holders: [],
    length: 0,
    scanned: false,
    held: false,
    viewAsked: false,
    mustCopy: false,
  }
}

function emptyCopy(node: ContainerNode): object {
  switch (node.kind) {
    case "array":
      return new Array<unknown>(node.length)
    case "map":
      return new Map()
    case "set":
      return new Set()
    default:
      return {}
  }
}

/**
 * Masks what is reachable from an error's `fields`. Each member is read once, into a graph with one
 * node per container: a cycle or a shared value is walked once, and depth costs no stack. Only a container that holds something to replace, at any depth, is copied; any
 * other is passed on as the same object, so it still renders through its own `toJSON`. One that must
 * be replaced and has a `toJSON` becomes the masked `toJSON()` answer. An `Error` that must be
 * replaced is dropped: as a plain record it would cross the RPC wire, which omits errors. Its
 * `toJSON` is never asked, because it may build another error and so recurse.
 */
export class FieldGraph {
  private readonly nodes = new Map<object, ContainerNode>()
  private readonly pending: Array<ContainerNode> = []
  private readonly root: ContainerNode
  private budget = MAX_MEMBERS

  /** `out` is the sanitized form of `raw`, so a member that refers back to `raw` becomes `out`. */
  constructor(raw: object, out: object) {
    this.root = { ...makeNode(raw, "record", 0), scanned: true, viewAsked: true, mustCopy: true, copy: out }
    this.nodes.set(raw, this.root)
  }

  /** Adds one top-level member. */
  add(name: string, member: unknown): void {
    this.hold(this.root, name, member)
  }

  /** Reads what is reachable from the added members and fills `out`. */
  finish(): void {
    // The queue grows while it is walked, so a container is first met at its smallest depth.
    for (const node of this.pending) {
      this.read(node)
    }
    const changed = [...this.nodes.values()].filter((node) => node.mustCopy)
    for (const node of changed) {
      node.copy ??= emptyCopy(node)
      for (const holder of node.holders) {
        if (!holder.mustCopy) {
          holder.mustCopy = true
          changed.push(holder)
        }
      }
    }
    for (const node of changed) {
      this.fill(node)
    }
  }

  private hold(holder: ContainerNode, name: unknown, member: unknown): void {
    holder.members.push([name, this.enter(holder, member, true)])
  }

  private mark(node: ContainerNode, name: unknown, marker: string): void {
    node.mustCopy = true
    node.members.push([name, marker])
  }

  /** Registers a container under `holder`. Answers the value, or the marker that takes its place. */
  private enter(holder: ContainerNode, value: unknown, held: boolean): unknown {
    if (typeof value !== "object" || value === null) {
      return value
    }
    let node = this.nodes.get(value)
    if (node === undefined) {
      let kind: ContainerKind | undefined
      try {
        kind = containerKind(value)
      } catch {
        holder.mustCopy = true
        return UNREADABLE_FIELD
      }
      if (kind === undefined) {
        return value
      }
      if (holder.depth >= MAX_DEPTH || this.budget <= 0) {
        holder.mustCopy = true
        return TRUNCATED_FIELD
      }
      this.budget -= 1
      node = makeNode(value, kind, holder.depth + 1)
      node.held = held
      this.nodes.set(value, node)
      this.pending.push(node)
    } else if (held && !node.held) {
      node.held = true
      this.pending.push(node)
    }
    node.holders.push(holder)
    return value
  }

  private read(node: ContainerNode): void {
    try {
      if (!node.scanned) {
        node.scanned = true
        this.scan(node)
      }
      if (node.held && !node.viewAsked && node.marker === undefined) {
        node.viewAsked = true
        this.askView(node)
      }
    } catch {
      node.marker = UNREADABLE_FIELD
      node.mustCopy = true
    }
  }

  private askView(node: ContainerNode): void {
    const { toJSON } = node.value as { readonly toJSON?: unknown }
    if (node.kind === "error" || typeof toJSON !== "function") {
      return
    }
    const answer: unknown = toJSON.call(node.value, "")
    if (answer !== node.value) {
      node.view = { answer: this.enter(node, answer, false) }
    }
  }

  private scan(node: ContainerNode): void {
    const { value } = node
    if (node.kind === "map") {
      for (const [k, v] of Map.prototype.entries.call(value)) {
        if (!this.spend(node, 1)) return
        if (isNestedSecretName(k)) this.mark(node, k, REDACTED_FIELD)
        else this.hold(node, this.enter(node, k, true), v)
      }
      return
    }
    if (node.kind === "set") {
      for (const item of Set.prototype.values.call(value)) {
        if (!this.spend(node, 1)) return
        this.hold(node, undefined, item)
      }
      return
    }
    if (node.kind === "array") {
      const { length } = value as ReadonlyArray<unknown>
      // A `Proxy` may answer any number here.
      if (!Number.isInteger(length) || length < 0) throw new RangeError("unreadable length")
      if (!this.spend(node, length)) return
      node.length = length
      for (let i = 0; i < node.length; i += 1) {
        this.scanProperty(node, i)
      }
      return
    }
    const names = Object.keys(value)
    if (!this.spend(node, names.length)) return
    for (const name of names) {
      if (isNestedSecretName(name)) this.mark(node, name, REDACTED_FIELD)
      else this.scanProperty(node, name)
    }
  }

  /** Takes `count` members off the budget, or marks the whole container as truncated. */
  private spend(node: ContainerNode, count: number): boolean {
    if (count > this.budget) {
      node.marker = TRUNCATED_FIELD
      node.mustCopy = true
      return false
    }
    this.budget -= count
    return true
  }

  private scanProperty(node: ContainerNode, name: string | number): void {
    try {
      const property = Object.getOwnPropertyDescriptor(node.value, name)
      if (property === undefined) return
      this.hold(node, name, property.get === undefined ? property.value : Reflect.get(node.value, name))
    } catch {
      this.mark(node, name, UNREADABLE_FIELD)
    }
  }

  /** What a copy holds in place of `value`; `undefined` for what neither wire can carry. */
  private resolve(value: unknown, asView = true): unknown {
    if (typeof value === "function") return undefined
    if (typeof value !== "object" || value === null) return value
    const node = this.nodes.get(value)
    if (node === undefined || !node.mustCopy) return value
    if (node.marker !== undefined) return node.marker
    if (node.kind === "error") return undefined
    // `JSON.stringify` does not ask an answer for its own `toJSON`, so one step is the whole view.
    return asView && node.view !== undefined ? this.resolve(node.view.answer, false) : node.copy
  }

  private fill(node: ContainerNode): void {
    const { copy } = node
    for (const [name, member] of node.members) {
      const masked = this.resolve(member)
      if (Array.isArray(copy)) {
        copy[name as number] = masked
        continue
      }
      const dropped = masked === undefined && member !== undefined
      if (dropped || (node === this.root && this.isError(member))) continue
      if (copy instanceof Set) copy.add(masked)
      else if (!(copy instanceof Map)) setOwn(copy as object, name as string, masked)
      else if (name === undefined || this.resolve(name) !== undefined) copy.set(this.resolve(name), masked)
    }
  }

  private isError(value: unknown): boolean {
    return typeof value === "object" && value !== null && this.nodes.get(value)?.kind === "error"
  }
}
