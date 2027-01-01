/**
 * Imports every subpath of the installed `@sibylline-labs/hera` in plain Node: no flag, no loader,
 * no bundler. Run it from a copy inside a consumer directory (`scripts/check-consumers.sh`), so the
 * package resolves the way an application's would.
 *
 * A subpath whose module graph needs something Node or the install lacks must fail on exactly that,
 * and load once it is supplied:
 *   --peers  the optional peer dependencies are installed
 *   --stub   `cloudflare:workers` and `cloudflare:workflows` resolve to Hera's own `/testing/*` stubs
 */
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const PACKAGE = "@sibylline-labs/hera";
const have = { peers: process.argv.includes("--peers"), workerd: process.argv.includes("--stub") };

const NEEDS = {
  workerd: [".", "./server", "./durable-object", "./worker", "./agent", "./workflow", "./oauth", "./testing/durable-object"],
  peers: ["./agent", "./testing/agent"],
};
const REFUSAL = {
  workerd: /^ERR_UNSUPPORTED_ESM_URL_SCHEME .*'cloudflare:'/,
  peers: /^ERR_MODULE_NOT_FOUND Cannot find package '(agents|@earendil-works\/[\w-]+)'/,
};

if (have.workerd) {
  registerHooks({
    resolve: (specifier, context, next) =>
      specifier === "cloudflare:workers" || specifier === "cloudflare:workflows"
        ? next(`${PACKAGE}/testing/${specifier.replace(":", "-")}`, { ...context, parentURL: import.meta.url })
        : next(specifier, context),
  });
}

const manifest = JSON.parse(readFileSync(new URL(`./node_modules/${PACKAGE}/package.json`, import.meta.url), "utf8"));
const subpaths = Object.keys(manifest.exports);
const failures = Object.values(NEEDS)
  .flat()
  .filter((subpath) => !subpaths.includes(subpath))
  .map((subpath) => `${subpath}: named in NEEDS but not exported`);
let loaded = 0;

for (const subpath of subpaths) {
  const missing = Object.keys(NEEDS).filter((need) => !have[need] && NEEDS[need].includes(subpath));
  try {
    await import(PACKAGE + subpath.slice(1));
    loaded += 1;
    if (missing.length > 0) failures.push(`${subpath}: loaded, but is listed as needing ${missing.join(", ")}`);
  } catch (error) {
    const reason = `${error.code ?? error.name} ${error.message.split("\n")[0]}`;
    if (!missing.some((need) => REFUSAL[need].test(reason))) failures.push(`${subpath}: ${reason}`);
  }
}

const setup = Object.keys(have).filter((need) => have[need]).join(" + ") || "no extras";
console.log(`node ${process.version}, ${setup}: ${loaded} of ${subpaths.length} subpaths load`);
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
