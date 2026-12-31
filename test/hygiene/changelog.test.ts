import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFragments, release, unreleasedEntries } from "../../scripts/changelog";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const HEAD = "# Changelog\n\n## [Unreleased]\n\n";
const OLD = "## [0.1.0] - 2026-01-01\n\n### Added\n\n- old\n";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(changelog: string, fragments: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hera-changelog-"));
  roots.push(root);
  fs.mkdirSync(path.join(root, "changelog.d"));
  fs.writeFileSync(path.join(root, "CHANGELOG.md"), changelog);
  for (const [name, body] of Object.entries(fragments)) fs.writeFileSync(path.join(root, "changelog.d", name), body);
  return root;
}

const read = (root: string): string => fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
const left = (root: string): string[] => fs.readdirSync(path.join(root, "changelog.d")).sort();

describe("changelog fragments", () => {
  // admits: boundary-io: a hand edit under [Unreleased] puts the merge conflict back, and a
  // misnamed or malformed fragment or a dead link would surface only at release; nothing else reads these files.
  it("has well-formed fragments with live links, and nothing written under [Unreleased]", () => {
    expect(unreleasedEntries(fs.readFileSync(path.join(REPO_ROOT, "CHANGELOG.md"), "utf8"))).toEqual([]);
    const dead = readFragments(REPO_ROOT).flatMap(({ name, body }) =>
      [...body.matchAll(/\]\(([^)\s]+)\)/g)]
        .map((m) => m[1]!.split("#")[0]!)
        .filter((href) => href !== "" && !/^(https?|mailto):/.test(href) && !fs.existsSync(path.join(REPO_ROOT, href)))
        .map((href) => `changelog.d/${name} -> ${href} (write links relative to the repository root)`),
    );
    expect(dead).toEqual([]);
  });

  // admits: boundary-io: wrong heading placement, category or file order, glued or re-written text,
  // or a fragment left behind, over real files.
  it("release assembles the fragments under a new heading and deletes them", () => {
    const root = fixture(HEAD + OLD, {
      "b.fixed.md": "\r\n- fix `$&` and $'\r\n  continued\r\n\r\n",
      "z.added.md": "- z",
      "a.added.md": "- a\n  - nested\n",
      "README.md": "# not a fragment\n",
      ".DS_Store": "junk",
    });
    release(root, "0.2.0", "2026-02-03");
    expect(read(root)).toBe(
      `${HEAD}## [0.2.0] - 2026-02-03\n\n### Added\n\n- a\n  - nested\n- z\n\n### Fixed\n\n- fix \`$&\` and $'\n  continued\n\n${OLD}`,
    );
    expect(left(root)).toEqual([".DS_Store", "README.md"]);
  });

  // admits: algorithmic: a release that goes ahead on a bad input would duplicate a version, bury a
  // hand-written entry or drop a fragment; each refusal must leave both the changelog and fragments.
  it.each([
    ["a bad version", "v0.2.0", HEAD + OLD, { "a.added.md": "- a" }, /X\.Y\.Z/],
    ["a repeated version", "0.1.0", HEAD + OLD, { "a.added.md": "- a" }, /already/],
    ["no fragments", "0.2.0", HEAD + OLD, {}, /no fragments/],
    ["a hand-written entry", "0.2.0", `${HEAD}### Added\n\n- x\n\n${OLD}`, { "a.added.md": "- a" }, /Unreleased/],
    ["a second Unreleased heading", "0.2.0", `${HEAD}${OLD}\n## [Unreleased]\n`, { "a.added.md": "- a" }, /Unreleased/],
    ["no category", "0.2.0", HEAD + OLD, { "a.md": "- a" }, /a\.md/],
    ["an unknown category", "0.2.0", HEAD + OLD, { "a.feature.md": "- a" }, /a\.feature\.md/],
    ["a name that is no slug", "0.2.0", HEAD + OLD, { "A_b.added.md": "- a" }, /A_b/],
    ["an empty fragment", "0.2.0", HEAD + OLD, { "a.added.md": "\n" }, /a\.added\.md/],
    ["prose", "0.2.0", HEAD + OLD, { "a.added.md": "a" }, /a\.added\.md/],
    ["an unindented wrapped line", "0.2.0", HEAD + OLD, { "a.added.md": "- a\nwrapped" }, /a\.added\.md/],
    ["a heading", "0.2.0", HEAD + OLD, { "a.added.md": "### Added\n\n- a" }, /a\.added\.md/],
  ])("release refuses %s and writes nothing", (_name, version, changelog, fragments, message) => {
    const root = fixture(changelog, fragments);
    expect(() => release(root, version, "2026-02-03")).toThrow(message);
    expect(read(root)).toBe(changelog);
    expect(left(root)).toEqual(Object.keys(fragments).sort());
  });
});
