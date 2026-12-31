/**
 * Changelog fragments. Each change adds its entry as a new file, `changelog.d/<slug>.<category>.md`,
 * so two pull requests never edit the same lines. A release folds the files into `CHANGELOG.md`
 * under a dated heading and deletes them.
 *
 * usage: bun scripts/changelog.ts X.Y.Z [YYYY-MM-DD]
 */
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const CATEGORIES = ["added", "changed", "deprecated", "removed", "fixed", "security"] as const;
type Category = (typeof CATEGORIES)[number];

export interface Fragment {
  readonly name: string;
  readonly category: Category;
  readonly body: string;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*\.([a-z]+)\.md$/;
const UNRELEASED = "## [Unreleased]";

const isCategory = (value: string | undefined): value is Category => CATEGORIES.some((c) => c === value);

/** Every fragment under `root/changelog.d`, in file-name order. Throws on the first one that is not well formed. */
export function readFragments(root: string): Fragment[] {
  const dir = join(root, "changelog.d");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name !== "README.md" && !name.startsWith("."))
    .sort()
    .map((name) => {
      const category = NAME.exec(name)?.[1];
      if (!isCategory(category)) {
        throw new Error(`changelog.d/${name}: name it <slug>.<${CATEGORIES.join("|")}>.md, the slug in lowercase-with-hyphens`);
      }
      const body = readFileSync(join(dir, name), "utf8").replace(/\r\n/g, "\n").trim();
      if (!body.startsWith("- ") || body.split("\n").some((line) => line !== "" && !/^(- |  )/.test(line))) {
        throw new Error(`changelog.d/${name}: write "- " bullets, and indent every continuation line by two spaces`);
      }
      return { name, category, body };
    });
}

/** The lines written under any `[Unreleased]` heading; a second such heading is itself reported. */
export function unreleasedEntries(changelog: string): string[] {
  const [, first, ...rest] = changelog.split(/^## \[Unreleased\][^\n]*$/m);
  if (first === undefined) return [`no "${UNRELEASED}" heading`];
  const lines = (first.split(/^## /m)[0] ?? "").split("\n").filter((line) => line.trim() !== "");
  return rest.length === 0 ? lines : [...lines, `a second "${UNRELEASED}" heading`];
}

export function release(root: string, version: string, date: string): void {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`version must be X.Y.Z, got "${version}"`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`date must be YYYY-MM-DD, got "${date}"`);
  const file = join(root, "CHANGELOG.md");
  const changelog = readFileSync(file, "utf8");
  if (changelog.includes(`\n## [${version}]`)) throw new Error(`CHANGELOG.md already has a [${version}] heading`);
  const stray = unreleasedEntries(changelog);
  if (stray.length > 0) {
    throw new Error(`[Unreleased] must be empty; move these into changelog.d/:\n${stray.join("\n")}`);
  }
  const fragments = readFragments(root);
  if (fragments.length === 0) throw new Error("changelog.d/ holds no fragments; there is nothing to release");

  const sections = CATEGORIES.flatMap((category) => {
    const bodies = fragments.filter((f) => f.category === category).map((f) => f.body);
    const title = category.charAt(0).toUpperCase() + category.slice(1);
    return bodies.length === 0 ? [] : [`### ${title}\n\n${bodies.join("\n")}`];
  });
  const block = `${UNRELEASED}\n\n## [${version}] - ${date}\n\n${sections.join("\n\n")}`;
  // A replacer function, so `$&` and the like in an entry stay literal.
  writeFileSync(file, changelog.replace(UNRELEASED, () => block));
  for (const { name } of fragments) rmSync(join(root, "changelog.d", name));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [version, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
  try {
    release(resolve(import.meta.dirname, ".."), version ?? "", date);
    console.log(`CHANGELOG.md: cut [${version}] - ${date}`);
  } catch (error) {
    console.error(`changelog: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
