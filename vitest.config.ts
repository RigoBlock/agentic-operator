import { defineConfig } from "vitest/config";
import path from "path";
import agents from "agents/vite";

export default defineConfig({
  plugins: [agents()],
  publicDir: false,
  test: {
    globals: true,
    environment: "node",
    testTimeout: 60_000,
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
    server: {
      deps: { inline: true },
    },
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "cloudflare:workers": path.resolve(__dirname, "./tests/cloudflareWorkersMock.ts"),
      "cloudflare:email": path.resolve(__dirname, "./tests/cloudflareEmailMock.ts"),
      // The SDK's ESM build omits .js extensions on relative imports, which
      // breaks native Node/Vitest resolution. Load the CJS build in tests
      // while wrangler's esbuild still bundles the ESM build for the Worker.
      "@gmx-io/sdk": path.resolve(__dirname, "./node_modules/@gmx-io/sdk/build/cjs/src/clients/v1/index.js"),
    },
  },
  resolve: {
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      { find: /^\/frontend\//, replacement: `${path.resolve(__dirname, "./public/frontend")}/` },
    ],
  },
});
