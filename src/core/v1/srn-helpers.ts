import {
  type ConfigSrn,
  type DoorSrn,
  type FlagSrn,
  type ObjSrn,
  type ResSrn,
  type SecretSrn,
  type SvcSrn,
  type WireSrn,
  parseSrnV1,
} from "./srn.js"

/** Derives a short service identifier from a target SRN (`svc`, `door`, or `res`). */
export function serviceSlugFromSrn(target: SvcSrn | DoorSrn | ResSrn): string {
  if (target.startsWith("srn:svc:")) return target.slice("srn:svc:".length)
  if (target.startsWith("srn:door:")) {
    const rest = target.slice("srn:door:".length)
    const slash = rest.indexOf("/")
    return slash === -1 ? rest : rest.slice(0, slash)
  }
  const rest = target.slice("srn:res:".length)
  const parts = rest.split("/")
  return parts[parts.length - 1] ?? rest
}

export function isQueueResSrn(srn: string): boolean {
  const p = parseSrnV1(srn)
  return p !== undefined && p.kind === "res" && p.resourceType === "queue" && p.resourceId !== undefined
}

export function isCronResSrn(srn: string): boolean {
  const p = parseSrnV1(srn)
  return (
    p !== undefined &&
    p.kind === "res" &&
    (p.resourceType === "cron" || p.resourceType === "alarm") &&
    p.resourceId !== undefined
  )
}

export function isPublicWebResSrn(srn: string): boolean {
  const p = parseSrnV1(srn)
  return p !== undefined && p.kind === "res" && p.provider === "public-web"
}

export const svcSrn = (service: string): SvcSrn => `srn:svc:${service}`
export const doorSrn = (service: string, door: string): DoorSrn => `srn:door:${service}/${door}`
export const resSrn = (provider: string, type: string, id?: string): ResSrn =>
  id ? `srn:res:${provider}/${type}/${id}` : `srn:res:${provider}/${type}`
export const queueResSrn = (queueName: string, provider = "cloudflare"): ResSrn =>
  `srn:res:${provider}/queue/${queueName}`
export const cronResSrn = (scheduleName: string, provider = "cloudflare"): ResSrn =>
  `srn:res:${provider}/cron/${scheduleName}`
export const objSrn = (owner: string, name: string, state?: string, version?: string): ObjSrn =>
  `srn:obj:${owner}/${name}${state ? `#${state}` : ""}${version ? `@${version}` : ""}`
export const wireSrn = (owner: string, name: string, version?: string): WireSrn =>
  `srn:wire:${owner}/${name}${version ? `@${version}` : ""}`
export const secretSrn = (owner: string, name: string): SecretSrn => `srn:secret:${owner}/${name}`
export const flagSrn = (owner: string, name: string): FlagSrn => `srn:flag:${owner}/${name}`
export const configSrn = (owner: string, name: string): ConfigSrn => `srn:config:${owner}/${name}`
