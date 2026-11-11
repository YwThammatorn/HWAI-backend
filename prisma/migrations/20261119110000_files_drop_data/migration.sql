-- Uploaded files move to object storage — step 3 of 3 (19/11/2569). See 20261119100000_files_storage_key for the order.
--
-- Run this only after `npm run files:to-s3` has finished. It stops with an error while any file still has no
-- storage_key (its bytes would be lost); otherwise it drops files.data and makes files.storage_key required.

DO $$
DECLARE pending integer;
BEGIN
  SELECT count(*) INTO pending FROM "files" WHERE "storage_key" IS NULL;
  IF pending > 0 THEN
    RAISE EXCEPTION 'files: % file(s) are not in object storage yet — run "npm run files:to-s3" and try again', pending;
  END IF;
END $$;

ALTER TABLE "files" DROP COLUMN "data";
ALTER TABLE "files" ALTER COLUMN "storage_key" SET NOT NULL;
