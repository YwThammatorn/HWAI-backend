-- Deadlines to the minute (11/2569; advisor: due_date was a date but the screen shows 11:59 PM).
-- - assignments.due_date (date) becomes assignments.due_at (timestamptz): a date D becomes 23:59:59 on D, Thai time (that
--   is what the screen showed and what "late" was judged by, so nothing becomes late or on time that was not).
-- - the late policy's closing day moves out of the late_policy JSON into assignments.late_close_at (timestamptz; a day D
--   becomes 23:59:59 on D, Thai time). late_policy and late_close_at are set together, and only with a due_at.
-- How many rows were converted: NOTICEs. A late policy that cannot be converted (no due date, no valid closeDate) stops the migration.

ALTER TABLE "assignments" ADD COLUMN "due_at" TIMESTAMPTZ(3);
ALTER TABLE "assignments" ADD COLUMN "late_close_at" TIMESTAMPTZ(3);

DO $$
DECLARE due_n integer; late_n integer; bad_n integer;
BEGIN
  SELECT count(*) INTO bad_n FROM "assignments"
  WHERE "late_policy" IS NOT NULL
    AND ("due_date" IS NULL OR coalesce("late_policy"->>'closeDate', '') !~ '^\d{4}-\d{2}-\d{2}$');
  IF bad_n > 0 THEN
    RAISE EXCEPTION 'assignments: % late policy(ies) have no due date or no valid closeDate - fix them before migrating', bad_n;
  END IF;

  UPDATE "assignments" SET "due_at" = (("due_date")::text || ' 23:59:59+07')::timestamptz WHERE "due_date" IS NOT NULL;
  GET DIAGNOSTICS due_n = ROW_COUNT;

  UPDATE "assignments"
  SET "late_close_at" = (("late_policy"->>'closeDate') || ' 23:59:59+07')::timestamptz,
      "late_policy" = "late_policy" - 'closeDate'
  WHERE "late_policy" IS NOT NULL;
  GET DIAGNOSTICS late_n = ROW_COUNT;

  RAISE NOTICE 'assignments: due_date -> due_at (% row(s)); late policy closeDate -> late_close_at (% row(s))', due_n, late_n;
END $$;

ALTER TABLE "assignments" DROP COLUMN "due_date";

ALTER TABLE "assignments" ADD CONSTRAINT "assignments_late_policy_check"
  CHECK (("late_policy" IS NULL) = ("late_close_at" IS NULL) AND ("late_policy" IS NULL OR "due_at" IS NOT NULL));
