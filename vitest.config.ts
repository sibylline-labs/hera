import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // workerd-only modules; outside workerd they are the Hera stubs.
      "cloudflare:workers": fileURLToPath(
        new URL("./src/testing/workers-stub/cloudflare-workers.ts", import.meta.url)
      ),
      "cloudflare:workflows": fileURLToPath(
        new URL("./src/testing/workers-stub/cloudflare-workflows.ts", import.meta.url)
      )
    }
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    globals: false,
    server: {
      deps: {
        // `agents` imports `cloudflare:workers`, which Vite's alias maps to the Hera stub.
        inline: ["agents"]
      }
    }
  }
});
