-- Score history (11/2569; advisor: instructor_score was a single value, so after an edit the old value was gone - who changed it,
-- from what to what, and when). score_changes is append-only: one row per change of a criterion's mark, or of a submission's total
-- (criterion_id null), with the old and new points and level, who changed it (null once that account is deleted), why, and when.
-- source says where the change came from: ai, instructor, csv_import (staff-created submission with scores), late_penalty (reserved: the
-- frontend takes late marks off itself), resubmission_reset (a student handed in again, so the result was cleared), rubric_restart
-- (the rubric changed and marks were carried over or dropped). The API writes a row in the same transaction as the change; no
-- endpoint edits or deletes one. GET /api/submissions/:id/score-history reads them. The history starts empty: earlier changes were
-- not recorded anywhere.

-- CreateEnum
CREATE TYPE "score_change_source" AS ENUM ('ai', 'instructor', 'csv_import', 'late_penalty', 'resubmission_reset', 'rubric_restart');

-- CreateTable
CREATE TABLE "score_changes" (
    "id" TEXT NOT NULL,
    "submission_id" TEXT NOT NULL,
    "criterion_id" TEXT,
    "criterion_key" TEXT,
    "source" "score_change_source" NOT NULL,
    "changed_by_user_id" TEXT,
    "old_score" DOUBLE PRECISION,
    "new_score" DOUBLE PRECISION,
    "old_level" INTEGER,
    "new_level" INTEGER,
    "reason" TEXT,
    "changed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "score_changes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "score_changes_submission_id_changed_at_idx" ON "score_changes"("submission_id", "changed_at");
CREATE INDEX "score_changes_criterion_id_idx" ON "score_changes"("criterion_id");

-- AddForeignKey
ALTER TABLE "score_changes" ADD CONSTRAINT "score_changes_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "score_changes" ADD CONSTRAINT "score_changes_criterion_id_fkey" FOREIGN KEY ("criterion_id") REFERENCES "rubric_criteria"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "score_changes" ADD CONSTRAINT "score_changes_changed_by_user_id_fkey" FOREIGN KEY ("changed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Business rules: a score is never negative, and a change must change something.
ALTER TABLE "score_changes" ADD CONSTRAINT "score_changes_values_check" CHECK (
  ("old_score" IS NULL OR "old_score" >= 0) AND ("new_score" IS NULL OR "new_score" >= 0)
  AND ("old_level" IS NULL OR "old_level" >= 0) AND ("new_level" IS NULL OR "new_level" >= 0)
  AND ("old_score" IS DISTINCT FROM "new_score" OR "old_level" IS DISTINCT FROM "new_level"));
