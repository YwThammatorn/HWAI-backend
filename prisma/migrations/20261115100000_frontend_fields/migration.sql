-- Fields the frontend keeps that were dropped on save (15/11/2569): rubrics.source_rubric_id (the rubric it
-- was copied from — only where it came from, so deleting that one sets it null),
-- calibration_runs.blind / saw_ai (null on older runs = not blind). Submission.late is computed by the API, not stored. Adds only.

-- AlterTable
ALTER TABLE "calibration_runs" ADD COLUMN     "blind" BOOLEAN,
ADD COLUMN     "saw_ai" BOOLEAN;

-- AlterTable
ALTER TABLE "rubrics" ADD COLUMN     "source_rubric_id" TEXT;

-- CreateIndex
CREATE INDEX "rubrics_source_rubric_id_idx" ON "rubrics"("source_rubric_id");

-- AddForeignKey
ALTER TABLE "rubrics" ADD CONSTRAINT "rubrics_source_rubric_id_fkey" FOREIGN KEY ("source_rubric_id") REFERENCES "rubrics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

