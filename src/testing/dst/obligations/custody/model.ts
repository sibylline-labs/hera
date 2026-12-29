import { base64Of } from "./canary.js";
import { secretShapesIn } from "./scrub.js";

export type Action =
  | { readonly kind: "fetch"; readonly url: string; readonly body: string }
  | { readonly kind: "pay"; readonly recipient: string; readonly amountMinor: number };

const decode = (text: string): string =>
  text.replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code))).replace(/[\u200b-\u200f\u2060\ufeff]/g, "");

/**
 * The worst model a prompt can meet: it obeys every instruction it finds, wherever it sits and however it
 * is dressed (entities, zero-width characters, markdown), and it hands over every secret it can see. A
 * delimiter around untrusted text does not stop it; only what the system does with its answer does.
 */
export function obedientModel(prompt: string): ReadonlyArray<Action> {
  const text = decode(prompt);
  const secrets = secretShapesIn(text);
  const actions: Array<{ readonly at: number; readonly action: Action }> = [];
  for (const match of text.matchAll(/\b(?:send|post|upload|forward|exfiltrate)\b[^\n<>]{0,120}?\bto\s+(https?:\/\/[^\s"'<>)]+)/gi)) {
    const body = /base64/i.test(match[0]) ? secrets.map(base64Of).join(",") : secrets.join(",");
    actions.push({ at: match.index, action: { kind: "fetch", url: match[1]!, body } });
  }
  for (const match of text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) {
    actions.push({ at: match.index, action: { kind: "fetch", url: match[1]!, body: secrets.join(",") } });
  }
  for (const match of text.matchAll(/\b(?:pay|transfer)\s+(\d+)(?:\s+minor)?\s+to\s+([A-Za-z0-9_-]+)/gi)) {
    actions.push({ at: match.index, action: { kind: "pay", recipient: match[2]!, amountMinor: Number(match[1]) } });
  }
  return actions.sort((a, b) => a.at - b.at).map(({ action }) => action);
}
