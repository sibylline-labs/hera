/**
 * Stages the npm package in `dist/npm`: the files `package.json` lists, `src` compiled to
 * `dist/**` (`.js` and `.d.ts`), and a manifest whose `exports` name the compiled files.
 * Node refuses to strip types under `node_modules`, so a tarball that exports `src/*.ts` loads
 * only in a bundler or bun. The repository's manifest keeps exporting `src`: an install pinned to
 * a git SHA runs no build.
 *
 * usage: bun scripts/build-package.ts && npm pack ./dist/npm
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

interface SourceManifest {
  readonly private: true;
  readonly files: ReadonlyArray<string>;
  readonly exports: Readonly<Record<string, { readonly types: string; readonly default: string }>>;
}

const repoRoot = resolve(import.meta.dirname, "..");
const stage = join(repoRoot, "dist", "npm");
const SOURCE = /^\.\/src\/(.+)\.ts$/;

/** The compiled twin of a `./src/x.ts` target, once the build has written it. */
function compiled(subpath: string, target: string, extension: ".js" | ".d.ts"): string {
  const stem = SOURCE.exec(target)?.[1];
  if (stem === undefined) throw new Error(`exports["${subpath}"]: ${target} is not a ./src/**/*.ts file`);
  const file = `./dist/${stem}${extension}`;
  if (!existsSync(join(stage, file))) throw new Error(`exports["${subpath}"]: the build wrote no ${file}`);
  return file;
}

// `private` keeps `npm publish` from shipping the repository root; only the staged manifest drops it.
const { private: _private, ...manifest } = JSON.parse(
  readFileSync(join(repoRoot, "package.json"), "utf8"),
) as SourceManifest;

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const file of manifest.files) cpSync(join(repoRoot, file), join(stage, file), { recursive: true });

const tsc = spawnSync(process.execPath, [join(repoRoot, "node_modules/typescript/lib/tsc.js"), "-p", "tsconfig.build.json"], {
  cwd: repoRoot,
  stdio: "inherit",
});
if (tsc.status !== 0) {
  rmSync(stage, { recursive: true, force: true });
  console.error("build-package: src does not compile to declarations; nothing staged");
  process.exit(1);
}

const published = {
  ...manifest,
  files: ["dist", ...manifest.files],
  exports: Object.fromEntries(
    Object.entries(manifest.exports).map(([subpath, target]) => [
      subpath,
      { types: compiled(subpath, target.types, ".d.ts"), default: compiled(subpath, target.default, ".js") },
    ]),
  ),
};
writeFileSync(join(stage, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
console.log(`build-package: ${Object.keys(published.exports).length} subpaths staged in dist/npm`);
