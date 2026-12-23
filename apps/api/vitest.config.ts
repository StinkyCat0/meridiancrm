import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globalSetup: ["./src/test/global-setup.ts"],
    env: {
      NODE_ENV: "test",
      DATABASE_URL: "file:./test.db",
      JWT_SECRET: "test-secret-that-is-long-enough-for-hs256-signing",
      WEBSITE_JWT_SECRET:
        "test-website-secret-that-is-long-enough-for-hs256-signing",
      SEED_DEMO: "0",
      ALLOW_PASSWORD_LOGIN: "1",
      WEBSITE_INTAKE_SECRET: "test-website-intake-secret-4f8a1c9e2b7d",
      WEBSITE_INTAKE_WORKSPACE_SLUG: "test-intake-workspace",
      WEBSITE_STUDIO_TOKEN: "test-website-studio-token-0123456789abcdef",
    },
    // SQLite has a single writer; keep suites serial and deterministic.
    fileParallelism: false,
    pool: "forks",
    maxWorkers: 1,
    isolate: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/test/**",
        "src/worker/**",
        "src/**/*.d.ts",
        "src/generated/**",
        "prisma/**",
      ],
      // Deliberately conservative floor: it fails a collapse in coverage without
      // penalising every untested branch. Raise as suites land, never lower.
      thresholds: {
        statements: 20,
        branches: 15,
        functions: 20,
        lines: 20,
      },
    },
  },
});
