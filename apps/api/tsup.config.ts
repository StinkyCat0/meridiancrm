import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/server.ts"],
  format: ["esm"],
  target: "node20",
  platform: "node",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  // Keep Prisma's runtime external; the generated client is bundled from src.
  external: ["@prisma/client"],
  // Contracts export TypeScript source; bundle them so `node dist/server.js` works
  // without a source loader in production.
  noExternal: ["@meridian/contracts"],
  splitting: false,
  minify: false,
});
