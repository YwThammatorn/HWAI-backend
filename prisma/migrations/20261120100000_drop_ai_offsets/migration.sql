-- No AI offsets any more (20/11/2569): the Calibration page no longer adjusts the AI per criterion ("Use these values"
-- is gone). A calibration run itself stays (sample work, the teacher's blind levels, compared with the AI).
--   rubrics.ai_offsets                  the per-criterion correction saved on a rubric
--   calibration_runs.applied_at         when "Use these values" was pressed
--   calibration_runs.applied_offsets    the offsets that press saved
--   submissions.ai_offsets_used         the correction in effect when the AI marked the work (this column was added by
--                                       20261115100000_frontend_fields, which no longer creates it; a database that
--                                       ran the earlier version of that migration still has it, hence IF EXISTS)
-- How many rows had a value in each column: a NOTICE. A client that still sends these fields is accepted and ignored.

DO $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM "rubrics" WHERE "ai_offsets" IS NOT NULL;
  RAISE NOTICE 'rubrics: dropping ai_offsets (% row(s) had a value)', n;

  SELECT count(*) INTO n FROM "calibration_runs" WHERE "applied_at" IS NOT NULL;
  RAISE NOTICE 'calibration_runs: dropping applied_at (% row(s) had a value)', n;

  SELECT count(*) INTO n FROM "calibration_runs" WHERE "applied_offsets" IS NOT NULL;
  RAISE NOTICE 'calibration_runs: dropping applied_offsets (% row(s) had a value)', n;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'submissions' AND column_name = 'ai_offsets_used'
  ) THEN
    EXECUTE 'SELECT count(*) FROM "submissions" WHERE "ai_offsets_used" IS NOT NULL' INTO n;
    RAISE NOTICE 'submissions: dropping ai_offsets_used (% row(s) had a value)', n;
  END IF;
END $$;

ALTER TABLE "rubrics" DROP COLUMN "ai_offsets";
ALTER TABLE "calibration_runs" DROP COLUMN "applied_at", DROP COLUMN "applied_offsets";
ALTER TABLE "submissions" DROP COLUMN IF EXISTS "ai_offsets_used";
