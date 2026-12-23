-- Enforce one Contact per case-insensitive email in each workspace.
--
-- Prisma cannot declare expression or partial unique indexes in schema.prisma,
-- so the database guarantee is created here. LOWER(email) is portable to the
-- planned Postgres migration path.
--
-- Existing duplicates collapse onto the earliest-created contact in the same
-- workspace. Related rows are re-pointed before duplicate contacts are deleted.

-- Map every duplicate row to its surviving contact. Rows without an email do
-- not participate, and workspaceId keeps tenants isolated.
CREATE TEMP TABLE "_ContactEmailMergeMap" AS
SELECT
  duplicate."id" AS "duplicateId",
  (
    SELECT keeper."id"
    FROM "Contact" AS keeper
    WHERE keeper."workspaceId" = duplicate."workspaceId"
      AND keeper."email" IS NOT NULL
      AND LOWER(keeper."email") = LOWER(duplicate."email")
    ORDER BY keeper."createdAt" ASC, keeper."id" ASC
    LIMIT 1
  ) AS "survivorId"
FROM "Contact" AS duplicate
WHERE duplicate."email" IS NOT NULL;

DELETE FROM "_ContactEmailMergeMap"
WHERE "duplicateId" = "survivorId";

-- Preserve fields the surviving contact does not already have.
UPDATE "Contact"
SET
  "phone" = COALESCE("phone", (
    SELECT duplicate."phone"
    FROM "Contact" AS duplicate
    JOIN "_ContactEmailMergeMap" AS map ON map."duplicateId" = duplicate."id"
    WHERE map."survivorId" = "Contact"."id"
      AND duplicate."phone" IS NOT NULL
    ORDER BY duplicate."createdAt" ASC, duplicate."id" ASC
    LIMIT 1
  )),
  "title" = COALESCE("title", (
    SELECT duplicate."title"
    FROM "Contact" AS duplicate
    JOIN "_ContactEmailMergeMap" AS map ON map."duplicateId" = duplicate."id"
    WHERE map."survivorId" = "Contact"."id"
      AND duplicate."title" IS NOT NULL
    ORDER BY duplicate."createdAt" ASC, duplicate."id" ASC
    LIMIT 1
  )),
  "companyId" = COALESCE("companyId", (
    SELECT duplicate."companyId"
    FROM "Contact" AS duplicate
    JOIN "_ContactEmailMergeMap" AS map ON map."duplicateId" = duplicate."id"
    WHERE map."survivorId" = "Contact"."id"
      AND duplicate."companyId" IS NOT NULL
    ORDER BY duplicate."createdAt" ASC, duplicate."id" ASC
    LIMIT 1
  )),
  "ownerId" = COALESCE("ownerId", (
    SELECT duplicate."ownerId"
    FROM "Contact" AS duplicate
    JOIN "_ContactEmailMergeMap" AS map ON map."duplicateId" = duplicate."id"
    WHERE map."survivorId" = "Contact"."id"
      AND duplicate."ownerId" IS NOT NULL
    ORDER BY duplicate."createdAt" ASC, duplicate."id" ASC
    LIMIT 1
  )),
  "tags" = CASE
    WHEN "tags" = '[]' THEN COALESCE((
      SELECT duplicate."tags"
      FROM "Contact" AS duplicate
      JOIN "_ContactEmailMergeMap" AS map ON map."duplicateId" = duplicate."id"
      WHERE map."survivorId" = "Contact"."id"
        AND duplicate."tags" IS NOT NULL
        AND duplicate."tags" <> '[]'
      ORDER BY duplicate."createdAt" ASC, duplicate."id" ASC
      LIMIT 1
    ), "tags")
    ELSE "tags"
  END
WHERE "id" IN (SELECT "survivorId" FROM "_ContactEmailMergeMap");

-- The surviving contact stays active when any merged duplicate was active.
UPDATE "Contact"
SET "archived" = FALSE
WHERE "archived" = TRUE
  AND "id" IN (
    SELECT map."survivorId"
    FROM "_ContactEmailMergeMap" AS map
    JOIN "Contact" AS duplicate ON duplicate."id" = map."duplicateId"
    WHERE duplicate."archived" = FALSE
  );

-- Re-point every foreign key that references Contact.
UPDATE "Deal"
SET "contactId" = (
  SELECT map."survivorId"
  FROM "_ContactEmailMergeMap" AS map
  WHERE map."duplicateId" = "Deal"."contactId"
)
WHERE "contactId" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

UPDATE "Activity"
SET "contactId" = (
  SELECT map."survivorId"
  FROM "_ContactEmailMergeMap" AS map
  WHERE map."duplicateId" = "Activity"."contactId"
)
WHERE "contactId" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

UPDATE "Job"
SET "contactId" = (
  SELECT map."survivorId"
  FROM "_ContactEmailMergeMap" AS map
  WHERE map."duplicateId" = "Job"."contactId"
)
WHERE "contactId" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

UPDATE "Estimate"
SET "contactId" = (
  SELECT map."survivorId"
  FROM "_ContactEmailMergeMap" AS map
  WHERE map."duplicateId" = "Estimate"."contactId"
)
WHERE "contactId" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

UPDATE "Communication"
SET "contactId" = (
  SELECT map."survivorId"
  FROM "_ContactEmailMergeMap" AS map
  WHERE map."duplicateId" = "Communication"."contactId"
)
WHERE "contactId" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

DELETE FROM "Contact"
WHERE "id" IN (SELECT "duplicateId" FROM "_ContactEmailMergeMap");

DROP TABLE "_ContactEmailMergeMap";

-- Case-insensitive email uniqueness per workspace; contacts without an email
-- are unaffected. The expression matches the intake lookup in public.ts.
CREATE UNIQUE INDEX "Contact_workspaceId_lower_email_key"
  ON "Contact"("workspaceId", LOWER("email"))
  WHERE "email" IS NOT NULL;
