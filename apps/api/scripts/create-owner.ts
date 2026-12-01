import { hashPassword } from "../src/lib/auth.js";
import { prisma } from "../src/lib/db.js";
import { STAGE_SEEDS } from "../src/routes/auth.js";

const DEFAULT_OWNER_NAME = "Workspace Owner";
const MIN_PASSWORD_LENGTH = 10;

function required(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const email = required("OWNER_EMAIL").toLowerCase();
  const password = process.env.OWNER_PASSWORD ?? "";
  const name = (process.env.OWNER_NAME ?? "").trim() || DEFAULT_OWNER_NAME;
  const workspaceName = required("WORKSPACE_NAME");
  const workspaceSlug = required("WORKSPACE_SLUG");

  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `OWNER_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }

  const passwordHash = await hashPassword(password);

  const owner = await prisma.$transaction(async (tx) => {
    const user = await tx.user.upsert({
      where: { email },
      update: { name, passwordHash },
      create: { email, name, passwordHash },
    });

    const workspace = await tx.workspace.upsert({
      where: { slug: workspaceSlug },
      update: { name: workspaceName },
      create: { name: workspaceName, slug: workspaceSlug },
    });

    await tx.membership.upsert({
      where: {
        userId_workspaceId: { userId: user.id, workspaceId: workspace.id },
      },
      update: { role: "OWNER" },
      create: { userId: user.id, workspaceId: workspace.id, role: "OWNER" },
    });

    const pipeline = await tx.pipeline.findFirst({
      where: { workspaceId: workspace.id },
      select: { id: true },
    });
    if (!pipeline) {
      await tx.pipeline.create({
        data: {
          workspaceId: workspace.id,
          name: "Growth",
          isDefault: true,
          stages: { create: STAGE_SEEDS.map((stage) => ({ ...stage })) },
        },
      });
    }

    return { email: user.email, slug: workspace.slug };
  });

  console.log(`Owner ready: ${owner.email} (workspace ${owner.slug})`);
}

main()
  .then(async () => {
    await prisma.$disconnect();
    process.exit(0);
  })
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    await prisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
