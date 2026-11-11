-- A snapshot is the Figma file's JSON, not images (11/2569). What the system keeps of a linked Figma file as it was when handed in is
-- the JSON the Figma REST API returns for it (GET /v1/files/:key), stored as a file in the bucket (through `files`), not jsonb and not
-- a picture per frame:
--   submission_snapshots.document_file_id  the whole Figma file as JSON (application/json), FK files RESTRICT, not null
--   submission_snapshots.figma_file_key    the file's key (text, null if unknown)
--   submission_snapshots.figma_version     the version / lastModified Figma reported (text, null if unknown)
--   snapshot_frames.file_id is dropped     there is no image any more; a frame is its Figma node id (frame_key, e.g. "12:34"), a name,
--   snapshot_frames.width / height (new)   and its size, so a box of fractions 0..1 (ai_evidence_refs) can be turned back into coordinates
-- ai_evidence_refs still points at snapshot_frames.
-- The earlier shape (20261122120000) held an image per frame and no JSON document, so a snapshot made that way cannot be converted: if
-- any exists the migration stops (RAISE EXCEPTION) instead of inventing a document. How many rows there were: a NOTICE.

DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM "submission_snapshots";
  IF n > 0 THEN
    RAISE EXCEPTION 'snapshot: % snapshot(s) hold images and no Figma JSON file - remove them (or add their JSON) before migrating', n;
  END IF;
  RAISE NOTICE 'snapshot: 0 snapshot(s) to convert';
END $$;

-- AlterTable
ALTER TABLE "submission_snapshots" ADD COLUMN "document_file_id" TEXT NOT NULL,
ADD COLUMN "figma_file_key" TEXT,
ADD COLUMN "figma_version" TEXT;

-- AlterTable
ALTER TABLE "snapshot_frames" DROP COLUMN "file_id",
ADD COLUMN "width" DOUBLE PRECISION,
ADD COLUMN "height" DOUBLE PRECISION;

-- CreateIndex
CREATE INDEX "submission_snapshots_document_file_id_idx" ON "submission_snapshots"("document_file_id");

-- AddForeignKey
ALTER TABLE "submission_snapshots" ADD CONSTRAINT "submission_snapshots_document_file_id_fkey" FOREIGN KEY ("document_file_id") REFERENCES "files"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Business rule: a frame's size, when known, is positive.
ALTER TABLE "snapshot_frames" ADD CONSTRAINT "snapshot_frames_size_check" CHECK (("width" IS NULL OR "width" > 0) AND ("height" IS NULL OR "height" > 0));
