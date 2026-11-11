-- The frozen copy of a linked design as rows linked to `files` (11/2569; advisor: Figma snapshots had no place, and files was not
-- connected to what was handed in). submissions.snapshot (jsonb { takenAt, sourceUrl?, frames: [{ id, name, image }] }, added by
-- 20261121100000) becomes submission_snapshots (one per submission: taken_at, source_url) + snapshot_frames (one per frame, in
-- order: frame_key = the id the frontend gave it, name, file_id -> files). A frame's image must be a stored file, as
-- /api/files/<id> or just <id>; anything else, a malformed snapshot or a repeated frame id stops the migration (RAISE EXCEPTION).
-- How many rows were converted: NOTICEs.

-- CreateTable
CREATE TABLE "submission_snapshots" (
    "submission_id" TEXT NOT NULL,
    "taken_at" TIMESTAMPTZ(3) NOT NULL,
    "source_url" TEXT,

    CONSTRAINT "submission_snapshots_pkey" PRIMARY KEY ("submission_id")
);

-- CreateTable
CREATE TABLE "snapshot_frames" (
    "id" TEXT NOT NULL,
    "submission_id" TEXT NOT NULL,
    "frame_key" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "file_id" TEXT NOT NULL,

    CONSTRAINT "snapshot_frames_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "snapshot_frames_file_id_idx" ON "snapshot_frames"("file_id");
CREATE UNIQUE INDEX "snapshot_frames_submission_id_frame_key_key" ON "snapshot_frames"("submission_id", "frame_key");
CREATE UNIQUE INDEX "snapshot_frames_submission_id_position_key" ON "snapshot_frames"("submission_id", "position");

-- AddForeignKey
ALTER TABLE "submission_snapshots" ADD CONSTRAINT "submission_snapshots_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "snapshot_frames" ADD CONSTRAINT "snapshot_frames_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submission_snapshots"("submission_id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "snapshot_frames" ADD CONSTRAINT "snapshot_frames_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
DECLARE bad integer; n_snap integer; n_frames integer;
BEGIN
  SELECT count(*) INTO bad FROM "submissions" s
  WHERE s."snapshot" IS NOT NULL AND (
    jsonb_typeof(s."snapshot") <> 'object' OR jsonb_typeof(s."snapshot"->'frames') IS DISTINCT FROM 'array'
    OR coalesce(s."snapshot"->>'takenAt', '') = '');
  IF bad > 0 THEN RAISE EXCEPTION 'snapshot: % snapshot(s) are not { takenAt, frames: [...] }', bad; END IF;

  SELECT count(*) INTO bad FROM "submissions" s, jsonb_array_elements(s."snapshot"->'frames') f
  WHERE s."snapshot" IS NOT NULL AND (
    jsonb_typeof(f) <> 'object' OR coalesce(f->>'id', '') = '' OR f->>'name' IS NULL
    OR NOT EXISTS (SELECT 1 FROM "files" x WHERE x."id" = regexp_replace(coalesce(f->>'image', ''), '^.*/', '')));
  IF bad > 0 THEN RAISE EXCEPTION 'snapshot: % frame(s) have no id / name or an image that is not a stored file (/api/files/<id>)', bad; END IF;

  SELECT count(*) INTO bad FROM (
    SELECT s."id", f->>'id' FROM "submissions" s, jsonb_array_elements(s."snapshot"->'frames') f WHERE s."snapshot" IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'snapshot: % frame id(s) are repeated inside one snapshot', bad; END IF;

  INSERT INTO "submission_snapshots" ("submission_id", "taken_at", "source_url")
  SELECT s."id", (s."snapshot"->>'takenAt')::timestamptz, s."snapshot"->>'sourceUrl' FROM "submissions" s WHERE s."snapshot" IS NOT NULL;
  GET DIAGNOSTICS n_snap = ROW_COUNT;

  INSERT INTO "snapshot_frames" ("id", "submission_id", "frame_key", "position", "name", "file_id")
  SELECT gen_random_uuid()::text, s."id", t.f->>'id', (t.ord - 1)::integer, t.f->>'name', regexp_replace(t.f->>'image', '^.*/', '')
  FROM "submissions" s, jsonb_array_elements(s."snapshot"->'frames') WITH ORDINALITY AS t(f, ord) WHERE s."snapshot" IS NOT NULL;
  GET DIAGNOSTICS n_frames = ROW_COUNT;

  RAISE NOTICE 'snapshot: % snapshot(s) with % frame(s) converted to rows', n_snap, n_frames;
END $$;

-- AlterTable
ALTER TABLE "submissions" DROP COLUMN "snapshot";
