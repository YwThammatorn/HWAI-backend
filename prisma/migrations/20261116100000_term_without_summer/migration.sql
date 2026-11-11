-- No summer term (16/11/2569): the term enum keeps '1', '2', '3'. Postgres can't drop a value from an enum, so
-- the type is rebuilt — the old one renamed, the new one created, courses.term (its only column) converted
-- (which rebuilds courses_active_section_key, the one index on it), the old type dropped.
--
-- Stops (changes nothing) if a course is in the summer term — fix that course first.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "courses" WHERE "term" = 'summer') THEN
    RAISE EXCEPTION 'courses: % course(s) are in the summer term — there is no summer term any more; change them first',
      (SELECT count(*) FROM "courses" WHERE "term" = 'summer');
  END IF;
END $$;

ALTER TYPE "term" RENAME TO "term_old";
CREATE TYPE "term" AS ENUM ('1', '2', '3');
ALTER TABLE "courses" ALTER COLUMN "term" TYPE "term" USING "term"::text::"term";
DROP TYPE "term_old";
