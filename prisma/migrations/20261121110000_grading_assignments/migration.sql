-- Which assignments a TA grades in a course (11/11/2569; HWAI-frontend GradingAssignment, scope "assignments").
-- One row per (course, TA) listing the assignments handed to them; a TA with no row in a course may grade everything there.
-- Deleting the course, the TA's user or an assignment removes the row / the entry with it. That the user is a TA of the course
-- and that every assignment belongs to it is checked by the API, like the rest of the section-role rules.

-- CreateTable
CREATE TABLE "grading_assignments" (
    "id" TEXT NOT NULL,
    "course_id" TEXT NOT NULL,
    "ta_user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "grading_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "grading_assignment_items" (
    "grading_assignment_id" TEXT NOT NULL,
    "assignment_id" TEXT NOT NULL,

    CONSTRAINT "grading_assignment_items_pkey" PRIMARY KEY ("grading_assignment_id","assignment_id")
);

-- CreateIndex
CREATE INDEX "grading_assignments_ta_user_id_idx" ON "grading_assignments"("ta_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "grading_assignments_course_id_ta_user_id_key" ON "grading_assignments"("course_id", "ta_user_id");

-- CreateIndex
CREATE INDEX "grading_assignment_items_assignment_id_idx" ON "grading_assignment_items"("assignment_id");

-- AddForeignKey
ALTER TABLE "grading_assignments" ADD CONSTRAINT "grading_assignments_course_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_assignments" ADD CONSTRAINT "grading_assignments_ta_user_id_fkey" FOREIGN KEY ("ta_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_assignment_items" ADD CONSTRAINT "grading_assignment_items_grading_assignment_id_fkey" FOREIGN KEY ("grading_assignment_id") REFERENCES "grading_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "grading_assignment_items" ADD CONSTRAINT "grading_assignment_items_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
