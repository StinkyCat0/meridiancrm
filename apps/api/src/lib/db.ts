import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client";

/** Locate apps/api/prisma from either src/lib or the bundled dist entrypoint. */
function prismaDirectory(): string {
  let directory = dirname(fileURLToPath(import.meta.url));
  while (true) {
    if (existsSync(resolve(directory, "prisma", "schema.prisma"))) {
      return resolve(directory, "prisma");
    }
    const parent = dirname(directory);
    if (parent === directory) return resolve(process.cwd(), "prisma");
    directory = parent;
  }
}

/**
 * Prisma 6 resolved relative SQLite URLs against prisma/schema.prisma.
 * Prisma 7's driver adapter resolves them against cwd, so resolve to the
 * historical apps/api/prisma directory to keep existing databases in place.
 */
function resolveDatabaseUrl(raw: string): string {
  if (!raw.startsWith("file:")) return raw;
  const value = raw.slice("file:".length);
  if (value.startsWith("/") || value.startsWith(":memory:")) return raw;
  const queryIndex = value.indexOf("?");
  const pathname = queryIndex === -1 ? value : value.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : value.slice(queryIndex);
  return `file:${resolve(prismaDirectory(), pathname)}${query}`;
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter: new PrismaBetterSqlite3(
      { url: resolveDatabaseUrl(process.env.DATABASE_URL ?? "file:./dev.db") },
      // Existing SQLite files were written by Prisma's native driver, which
      // stores DateTime values as Unix epoch milliseconds.
      { timestampFormat: "unixepoch-ms" },
    ),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

let configured: Promise<void> | null = null;

/**
 * SQLite pragmas the app relies on: WAL keeps readers from blocking the writer,
 * the busy timeout turns lock contention into a short wait, and foreign keys
 * enforce the workspace chains the schema declares. Prisma already enables
 * foreign keys per connection, but setting them here is harmless and explicit.
 * Idempotent: callers may invoke this on every boot; the promise is cached and
 * failures are logged rather than thrown so a missing pragma never blocks boot.
 */
export function configureDatabase(): Promise<void> {
  configured ??= (async () => {
    // journal_mode reports the resulting mode as a row, so it needs queryRaw.
    try {
      await prisma.$queryRawUnsafe("PRAGMA journal_mode=WAL");
    } catch (error) {
      console.error(
        "database configuration failed: PRAGMA journal_mode=WAL",
        error,
      );
    }
    try {
      await prisma.$queryRawUnsafe("PRAGMA busy_timeout=5000");
    } catch (error) {
      console.error(
        "database configuration failed: PRAGMA busy_timeout=5000",
        error,
      );
    }
    try {
      await prisma.$executeRawUnsafe("PRAGMA foreign_keys=ON");
    } catch (error) {
      console.error(
        "database configuration failed: PRAGMA foreign_keys=ON",
        error,
      );
    }
  })();
  return configured;
}
