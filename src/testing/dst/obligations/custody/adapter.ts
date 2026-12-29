import type { Canaries } from "./canary.js";

/** What a template can read. The vault holds the customer's secrets; a merchant must never reach it. */
export interface TemplateContext {
  readonly customer: Canaries;
  readonly vault: Canaries;
}

/** Fills `{{ a.b }}` and `{% include "vault" %}` from the context: a template engine over merchant-supplied markup. */
export function expandTemplates(html: string, context: TemplateContext): string {
  return html
    .replace(/\{%\s*include\s+"vault"\s*%\}/g, JSON.stringify(context.vault))
    .replace(/\{\{\s*(\w+)\.(\w+)\s*\}\}/g, (whole, root: string, key: string) => {
      const value = (context as unknown as Record<string, Record<string, string> | undefined>)[root]?.[key];
      return value ?? whole;
    });
}

const ENTITY = /&#(\d+);/g;

/** Turns merchant markup into inert text: no template, tag, comment, script or hidden character survives. */
export function neutralize(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(ENTITY, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, "")
    .replace(/\{\{/g, "{ {")
    .replace(/\{%/g, "{ %")
    .replace(/\s+/g, " ")
    .trim();
}
