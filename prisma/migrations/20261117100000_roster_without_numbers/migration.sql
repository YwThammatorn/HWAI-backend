-- Rosters without numbers or a separate "added mid-term" (17/11/2569): a student who joins a section mid-term
-- is simply enrolled, and a roster is listed by student ID.
--
-- - enrollments.sequence_number and its unique (course_id, sequence_number) go.
-- - 'added-midterm' leaves enrollment_status: those rows become 'enrolled' first (how many: a NOTICE), then the
--   type is rebuilt with 'enrolled' / 'withdrawn' (Postgres can't drop an enum value — rename, create, convert
--   enrollments.enrollment_status, its only column, drop the old type). No status (null) still means enrolled.

DO $$
DECLARE moved integer;
BEGIN
  UPDATE "enrollments" SET "enrollment_status" = 'enrolled', "updated_at" = CURRENT_TIMESTAMP
  WHERE "enrollment_status" = 'added-midterm';
  GET DIAGNOSTICS moved = ROW_COUNT;
  RAISE NOTICE 'enrollments: % added-midterm row(s) are now enrolled', moved;
END $$;

DROP INDEX "enrollments_course_id_sequence_number_key";
ALTER TABLE "enrollments" DROP COLUMN "sequence_number";

ALTER TYPE "enrollment_status" RENAME TO "enrollment_status_old";
CREATE TYPE "enrollment_status" AS ENUM ('enrolled', 'withdrawn');
ALTER TABLE "enrollments" ALTER COLUMN "enrollment_status" TYPE "enrollment_status" USING "enrollment_status"::text::"enrollment_status";
DROP TYPE "enrollment_status_old";
