-- Attachments as rows linked to `files` (11/2569; advisor: the files table was not connected to what was handed in).
-- submissions.attachments / assignments.attachments (jsonb arrays of { id, kind, name, source, ref }) become
-- submission_attachments / assignment_attachments: one row per attachment, in order. An upload (source "upload", ref = file id)
-- points at its row in files (file_id; a file that is in use cannot be deleted), a link (source "url") keeps its address (url) -
-- exactly one of the two. The id the frontend gave an attachment is kept as client_id. An upload whose file does not exist, an
-- attachment that is not well formed or a repeated id inside one submission / assignment stops the migration (RAISE EXCEPTION).
-- How many rows were converted: NOTICEs.

-- CreateEnum
CREATE TYPE "attachment_kind" AS ENUM ('file', 'image', 'link');

-- CreateTable
CREATE TABLE "submission_attachments" (
    "id" TEXT NOT NULL,
    "submission_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" "attachment_kind" NOT NULL,
    "name" TEXT NOT NULL,
    "file_id" TEXT,
    "url" TEXT,

    CONSTRAINT "submission_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assignment_attachments" (
    "id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,
    "client_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" "attachment_kind" NOT NULL,
    "name" TEXT NOT NULL,
    "file_id" TEXT,
    "url" TEXT,

    CONSTRAINT "assignment_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "submission_attachments_file_id_idx" ON "submission_attachments"("file_id");
CREATE UNIQUE INDEX "submission_attachments_submission_id_client_id_key" ON "submission_attachments"("submission_id", "client_id");
CREATE UNIQUE INDEX "submission_attachments_submission_id_position_key" ON "submission_attachments"("submission_id", "position");
CREATE INDEX "assignment_attachments_file_id_idx" ON "assignment_attachments"("file_id");
CREATE UNIQUE INDEX "assignment_attachments_assignment_id_client_id_key" ON "assignment_attachments"("assignment_id", "client_id");
CREATE UNIQUE INDEX "assignment_attachments_assignment_id_position_key" ON "assignment_attachments"("assignment_id", "position");

-- AddForeignKey
ALTER TABLE "submission_attachments" ADD CONSTRAINT "submission_attachments_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "submission_attachments" ADD CONSTRAINT "submission_attachments_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "assignment_attachments" ADD CONSTRAINT "assignment_attachments_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "assignment_attachments" ADD CONSTRAINT "assignment_attachments_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An attachment is an upload or a link, never both and never neither.
ALTER TABLE "submission_attachments" ADD CONSTRAINT "submission_attachments_target_check" CHECK (("file_id" IS NULL) <> ("url" IS NULL) AND "position" >= 0);
ALTER TABLE "assignment_attachments" ADD CONSTRAINT "assignment_attachments_target_check" CHECK (("file_id" IS NULL) <> ("url" IS NULL) AND "position" >= 0);

DO $$
DECLARE bad integer; n_sub integer; n_asg integer;
BEGIN
  -- every element must be an object with a valid kind and source, a non-empty id and ref, and a name
  SELECT count(*) INTO bad FROM (
    SELECT a FROM "submissions" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a
    UNION ALL
    SELECT a FROM "assignments" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a
  ) x
  WHERE jsonb_typeof(a) <> 'object' OR coalesce(a->>'kind', '') NOT IN ('file', 'image', 'link') OR coalesce(a->>'source', '') NOT IN ('upload', 'url')
     OR coalesce(a->>'id', '') = '' OR coalesce(a->>'ref', '') = '' OR a->>'name' IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'attachments: % attachment(s) are not { id, kind, name, source, ref } with a valid kind and source', bad; END IF;

  -- an upload must be a file that exists
  SELECT count(*) INTO bad FROM (
    SELECT a FROM "submissions" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a
    UNION ALL
    SELECT a FROM "assignments" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a
  ) x
  WHERE a->>'source' = 'upload' AND NOT EXISTS (SELECT 1 FROM "files" f WHERE f."id" = a->>'ref');
  IF bad > 0 THEN RAISE EXCEPTION 'attachments: % upload(s) point at a file that is not in files', bad; END IF;

  -- the same id twice in one submission / assignment
  SELECT count(*) INTO bad FROM (
    SELECT s."id", a->>'id' FROM "submissions" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'attachments: % submission attachment id(s) are repeated inside one submission', bad; END IF;
  SELECT count(*) INTO bad FROM (
    SELECT s."id", a->>'id' FROM "assignments" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) a GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'attachments: % assignment attachment id(s) are repeated inside one assignment', bad; END IF;

  INSERT INTO "submission_attachments" ("id", "submission_id", "client_id", "position", "kind", "name", "file_id", "url")
  SELECT gen_random_uuid()::text, s."id", t.a->>'id', (t.ord - 1)::integer, (t.a->>'kind')::"attachment_kind", t.a->>'name',
         CASE WHEN t.a->>'source' = 'upload' THEN t.a->>'ref' END, CASE WHEN t.a->>'source' = 'url' THEN t.a->>'ref' END
  FROM "submissions" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) WITH ORDINALITY AS t(a, ord);
  GET DIAGNOSTICS n_sub = ROW_COUNT;

  INSERT INTO "assignment_attachments" ("id", "assignment_id", "client_id", "position", "kind", "name", "file_id", "url")
  SELECT gen_random_uuid()::text, s."id", t.a->>'id', (t.ord - 1)::integer, (t.a->>'kind')::"attachment_kind", t.a->>'name',
         CASE WHEN t.a->>'source' = 'upload' THEN t.a->>'ref' END, CASE WHEN t.a->>'source' = 'url' THEN t.a->>'ref' END
  FROM "assignments" s, jsonb_array_elements(CASE WHEN jsonb_typeof(s."attachments") = 'array' THEN s."attachments" ELSE '[]'::jsonb END) WITH ORDINALITY AS t(a, ord);
  GET DIAGNOSTICS n_asg = ROW_COUNT;

  RAISE NOTICE 'attachments: % submission attachment(s) and % assignment attachment(s) converted to rows', n_sub, n_asg;
END $$;

-- AlterTable
ALTER TABLE "submissions" DROP COLUMN "attachments";
ALTER TABLE "assignments" DROP COLUMN "attachments";
