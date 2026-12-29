/** Shapes of the secrets a checkout handles. A scrubber works from shapes: it cannot know the next secret. */
export const SECRET_SHAPES = [
  { label: "card", pattern: /\b\d{13,19}\b/g },
  { label: "key", pattern: /\bsk_(?:live|test)_[A-Za-z0-9]{8,}/g },
  { label: "cookie", pattern: /\b(?:session|sid)=[A-Za-z0-9._-]{8,}/g },
] as const;

export function scrub(text: string): string {
  return SECRET_SHAPES.reduce((out, { label, pattern }) => out.replace(pattern, `[${label}]`), text);
}

/** Every secret-shaped string in `text`. */
export const secretShapesIn = (text: string): ReadonlyArray<string> =>
  SECRET_SHAPES.flatMap(({ pattern }) => text.match(pattern) ?? []);
