-- Uploaded files move from PostgreSQL (files.data, bytea) to S3-compatible object storage — step 1 of 3 (19/11/2569).
--
-- DEPLOY ORDER (stop the API first; the old code can't run on this schema):
--   1. npx prisma migrate deploy        -> this migration (adds storage_key, keeps data, but nullable). If `files` has rows,
--                                          the run then stops at 20261119110000_files_drop_data with "N file(s) are not in object
--                                          storage yet" — expected; carry on with step 2 (a database with no files passes both).
--   2. npm run files:to-s3           -> copies every file's bytes into the bucket and sets storage_key (safe to re-run;
--                                          skips rows already moved)
--   3. npx prisma migrate resolve --rolled-back 20261119110000_files_drop_data   (only if step 1 stopped there)
--      npx prisma migrate deploy        -> 20261119110000_files_drop_data: stops with an error if any row still has no
--                                          storage_key, otherwise drops data and makes storage_key NOT NULL
--   4. start the new API
-- Until step 2 has run, files that were stored in the database can't be opened.
--
-- This step:
-- - files.storage_key (text, unique, null for now): the object's key in the bucket, "files/<id>".
-- - files.data may be null from now on, so the new code can insert a row without bytes.
-- - files.uploaded_by (an email as plain text) becomes files.uploaded_by_user_id -> users.id ON DELETE SET NULL. The
--   user is found by the email (case-insensitively); an email that matches nobody becomes null. How many: a NOTICE.

ALTER TABLE "files" ADD COLUMN "storage_key" TEXT;
CREATE UNIQUE INDEX "files_storage_key_key" ON "files"("storage_key");
ALTER TABLE "files" ALTER COLUMN "data" DROP NOT NULL;

ALTER TABLE "files" ADD COLUMN "uploaded_by_user_id" TEXT;

DO $$
DECLARE mapped integer; unmatched integer;
BEGIN
  UPDATE "files" f SET "uploaded_by_user_id" = u."id"
  FROM "users" u
  WHERE f."uploaded_by" IS NOT NULL AND lower(btrim(f."uploaded_by")) = u."email";
  GET DIAGNOSTICS mapped = ROW_COUNT;
  SELECT count(*) INTO unmatched FROM "files" WHERE "uploaded_by" IS NOT NULL AND "uploaded_by_user_id" IS NULL;
  RAISE NOTICE 'files: % uploader(s) matched to a user, % email(s) matched nobody (uploaded_by_user_id = null)', mapped, unmatched;
END $$;

ALTER TABLE "files" DROP COLUMN "uploaded_by";
ALTER TABLE "files" ADD CONSTRAINT "files_uploaded_by_user_id_fkey" FOREIGN KEY ("uploaded_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
