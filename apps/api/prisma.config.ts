import "dotenv/config";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "prisma/config";

/**
 * Prisma 6 resolved relative SQLite URLs against prisma/schema.prisma.
 * Prisma 7 resolves them against this config file, so expand them back to the
 * historical apps/api/prisma directory to keep existing databases and docs.
 */
function resolveDatabaseUrl(raw: string): string {
  if (!raw.startsWith("file:")) return raw;
  const value = raw.slice("file:".length);
  if (value.startsWith("/") || value.startsWith(":memory:")) return raw;
  const queryIndex = value.indexOf("?");
  const pathname = queryIndex === -1 ? value : value.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : value.slice(queryIndex);
  const prismaDir = fileURLToPath(new URL("./prisma", import.meta.url));
  return `file:${resolve(prismaDir, pathname)}${query}`;
}

const databaseUrl = process.env.DATABASE_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx prisma/seed.ts",
  },
  // Commands such as `prisma generate` do not need a datasource; database
  // commands fail with Prisma's own missing-datasource error when unset.
  datasource: databaseUrl
    ? { url: resolveDatabaseUrl(databaseUrl) }
    : undefined,
});
