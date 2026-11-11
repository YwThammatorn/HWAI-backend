-- Scores as rows (11/2569; advisor: per-criterion marks, the AI's results and the teacher's calibration were jsonb, so AI-vs-teacher
-- agreement per criterion and the share of students passing each CLO could not be worked out).
--   submissions.criterion_scores / criterion_comments (jsonb { criterionKey: ... })  -> criterion_scores rows, source 'instructor'
--   submissions.ai_criterion_scores / ai_evidence                                     -> criterion_scores rows, source 'ai'
--       (the AI's reason lives on its row; where it looked is ai_evidence_refs, one row per place: a frame of the submission's
--        snapshot, a label and a box of fractions 0..1)
--   calibration_runs.teacher_levels (jsonb { sample: { criterionKey: level } })      -> calibration_teacher_levels rows
-- submissions.rubric_version_id says which version of the rubric the marks were given against (the assignment's oldest rubric, in its
-- current version: every existing rubric has only version 1). level_index is the level a mark falls on (the nearest level by points).
-- The totals submissions.instructor_score / ai_score stay as they are: they are what the server computes from these rows, and the
-- only score an exam or work without a rubric has.
-- A mark (or comment, evidence, teacher level) for a criterion that is not in the assignment's rubric, an assignment with marks but
-- no rubric, an evidence reference to a frame that is not in the submission's snapshot, or a value of the wrong kind stops the
-- migration (RAISE EXCEPTION). How many rows were made: NOTICEs.

-- CreateEnum
CREATE TYPE "score_source" AS ENUM ('ai', 'instructor');

-- AlterTable
ALTER TABLE "submissions" ADD COLUMN "rubric_version_id" TEXT;

-- CreateTable
CREATE TABLE "criterion_scores" (
    "id" TEXT NOT NULL,
    "submission_id" TEXT NOT NULL,
    "criterion_id" TEXT NOT NULL,
    "source" "score_source" NOT NULL,
    "score" DOUBLE PRECISION,
    "level_index" INTEGER,
    "comment" TEXT,
    "reason" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "criterion_scores_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_evidence_refs" (
    "id" TEXT NOT NULL,
    "criterion_score_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "frame_id" TEXT NOT NULL,
    "label" TEXT,
    "box_x" DOUBLE PRECISION,
    "box_y" DOUBLE PRECISION,
    "box_w" DOUBLE PRECISION,
    "box_h" DOUBLE PRECISION,

    CONSTRAINT "ai_evidence_refs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "calibration_teacher_levels" (
    "run_id" TEXT NOT NULL,
    "sample_key" TEXT NOT NULL,
    "criterion_id" TEXT NOT NULL,
    "level_index" INTEGER NOT NULL,

    CONSTRAINT "calibration_teacher_levels_pkey" PRIMARY KEY ("run_id","sample_key","criterion_id")
);

-- CreateIndex
CREATE INDEX "criterion_scores_criterion_id_idx" ON "criterion_scores"("criterion_id");
CREATE UNIQUE INDEX "criterion_scores_submission_id_criterion_id_source_key" ON "criterion_scores"("submission_id", "criterion_id", "source");
CREATE INDEX "ai_evidence_refs_frame_id_idx" ON "ai_evidence_refs"("frame_id");
CREATE UNIQUE INDEX "ai_evidence_refs_criterion_score_id_position_key" ON "ai_evidence_refs"("criterion_score_id", "position");
CREATE INDEX "calibration_teacher_levels_criterion_id_idx" ON "calibration_teacher_levels"("criterion_id");
CREATE INDEX "submissions_rubric_version_id_idx" ON "submissions"("rubric_version_id");

-- AddForeignKey
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_rubric_version_id_fkey" FOREIGN KEY ("rubric_version_id") REFERENCES "rubric_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "criterion_scores" ADD CONSTRAINT "criterion_scores_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "criterion_scores" ADD CONSTRAINT "criterion_scores_criterion_id_fkey" FOREIGN KEY ("criterion_id") REFERENCES "rubric_criteria"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_evidence_refs" ADD CONSTRAINT "ai_evidence_refs_criterion_score_id_fkey" FOREIGN KEY ("criterion_score_id") REFERENCES "criterion_scores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ai_evidence_refs" ADD CONSTRAINT "ai_evidence_refs_frame_id_fkey" FOREIGN KEY ("frame_id") REFERENCES "snapshot_frames"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "calibration_teacher_levels" ADD CONSTRAINT "calibration_teacher_levels_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "calibration_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "calibration_teacher_levels" ADD CONSTRAINT "calibration_teacher_levels_criterion_id_fkey" FOREIGN KEY ("criterion_id") REFERENCES "rubric_criteria"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Business rules
ALTER TABLE "criterion_scores" ADD CONSTRAINT "criterion_scores_values_check" CHECK (
  ("score" IS NULL OR "score" >= 0) AND ("level_index" IS NULL OR "level_index" >= 0)
  AND ("source" = 'instructor' OR "comment" IS NULL) AND ("source" = 'ai' OR "reason" IS NULL)
  AND ("score" IS NOT NULL OR "comment" IS NOT NULL OR "reason" IS NOT NULL));
ALTER TABLE "ai_evidence_refs" ADD CONSTRAINT "ai_evidence_refs_box_check" CHECK (
  "position" >= 0 AND (
    ("box_x" IS NULL AND "box_y" IS NULL AND "box_w" IS NULL AND "box_h" IS NULL)
    OR ("box_x" BETWEEN 0 AND 1 AND "box_y" BETWEEN 0 AND 1 AND "box_w" BETWEEN 0 AND 1 AND "box_h" BETWEEN 0 AND 1)));
ALTER TABLE "calibration_teacher_levels" ADD CONSTRAINT "calibration_teacher_levels_level_check" CHECK ("level_index" >= 0);

-- Which submissions have per-criterion data, and the rubric version to read it against.
CREATE TEMP TABLE "_scored" AS
SELECT s."id" AS "submission_id",
       (SELECT r."current_version_id" FROM "rubrics" r WHERE r."assignment_id" = s."assignment_id" ORDER BY r."created_at", r."id" LIMIT 1) AS "version_id"
FROM "submissions" s
WHERE coalesce(jsonb_typeof(s."criterion_scores") = 'object' AND s."criterion_scores" <> '{}'::jsonb, false)
   OR coalesce(jsonb_typeof(s."criterion_comments") = 'object' AND s."criterion_comments" <> '{}'::jsonb, false)
   OR coalesce(jsonb_typeof(s."ai_criterion_scores") = 'object' AND s."ai_criterion_scores" <> '{}'::jsonb, false)
   OR coalesce(jsonb_typeof(s."ai_evidence") = 'object' AND s."ai_evidence" <> '{}'::jsonb, false);

DO $$
DECLARE bad integer; n_instructor integer; n_ai integer; n_refs integer; n_levels integer; n_versioned integer;
BEGIN
  SELECT count(*) INTO bad FROM "_scored" WHERE "version_id" IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % submission(s) have per-criterion data but their assignment has no rubric', bad; END IF;

  -- the four maps must be objects of the right kind of value
  SELECT count(*) INTO bad FROM "submissions" s
  WHERE (s."criterion_scores" IS NOT NULL AND jsonb_typeof(s."criterion_scores") <> 'object')
     OR (s."criterion_comments" IS NOT NULL AND jsonb_typeof(s."criterion_comments") <> 'object')
     OR (s."ai_criterion_scores" IS NOT NULL AND jsonb_typeof(s."ai_criterion_scores") <> 'object')
     OR (s."ai_evidence" IS NOT NULL AND jsonb_typeof(s."ai_evidence") <> 'object');
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % submission(s) have a per-criterion map that is not an object', bad; END IF;

  SELECT count(*) INTO bad FROM (
    SELECT e.value FROM "submissions" s, jsonb_each(coalesce(s."criterion_scores", '{}'::jsonb)) e
    UNION ALL SELECT e.value FROM "submissions" s, jsonb_each(coalesce(s."ai_criterion_scores", '{}'::jsonb)) e
  ) v WHERE jsonb_typeof(v.value) <> 'number' OR (v.value)::text::float8 < 0;
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % per-criterion score(s) are not a number of 0 or more', bad; END IF;

  SELECT count(*) INTO bad FROM "submissions" s, jsonb_each(coalesce(s."criterion_comments", '{}'::jsonb)) e WHERE jsonb_typeof(e.value) <> 'string';
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % criterion comment(s) are not text', bad; END IF;

  SELECT count(*) INTO bad FROM "submissions" s, jsonb_each(coalesce(s."ai_evidence", '{}'::jsonb)) e
  WHERE jsonb_typeof(e.value) <> 'object' OR jsonb_typeof(e.value->'reason') IS DISTINCT FROM 'string' OR jsonb_typeof(e.value->'refs') IS DISTINCT FROM 'array';
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % AI evidence entr(ies) are not { reason, refs: [...] }', bad; END IF;

  -- every key must be a criterion of the rubric version
  SELECT count(*) INTO bad FROM (
    SELECT sc."submission_id", sc."version_id", k.key
    FROM "_scored" sc JOIN "submissions" s ON s."id" = sc."submission_id",
         LATERAL (
           SELECT jsonb_object_keys(coalesce(s."criterion_scores", '{}'::jsonb)) AS key
           UNION SELECT jsonb_object_keys(coalesce(s."criterion_comments", '{}'::jsonb))
           UNION SELECT jsonb_object_keys(coalesce(s."ai_criterion_scores", '{}'::jsonb))
           UNION SELECT jsonb_object_keys(coalesce(s."ai_evidence", '{}'::jsonb))
         ) k
  ) x WHERE NOT EXISTS (SELECT 1 FROM "rubric_criteria" c WHERE c."rubric_version_id" = x."version_id" AND c."criterion_key" = x.key);
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % per-criterion key(s) are not criteria of the assignment''s rubric', bad; END IF;

  -- evidence references must point at frames of the submission's snapshot, with a whole box of fractions
  SELECT count(*) INTO bad
  FROM "submissions" s, jsonb_each(coalesce(s."ai_evidence", '{}'::jsonb)) e, jsonb_array_elements(e.value->'refs') r
  WHERE jsonb_typeof(r) <> 'object' OR coalesce(r->>'frameId', '') = ''
     OR NOT EXISTS (SELECT 1 FROM "snapshot_frames" f WHERE f."submission_id" = s."id" AND f."frame_key" = r->>'frameId');
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % evidence reference(s) point at a frame that is not in the submission''s snapshot', bad; END IF;
  SELECT count(*) INTO bad
  FROM "submissions" s, jsonb_each(coalesce(s."ai_evidence", '{}'::jsonb)) e, jsonb_array_elements(e.value->'refs') r
  WHERE r->'box' IS NOT NULL AND jsonb_typeof(r->'box') <> 'null' AND (
    jsonb_typeof(r->'box') <> 'object'
    OR EXISTS (SELECT 1 FROM unnest(ARRAY['x', 'y', 'w', 'h']) AS side
               WHERE jsonb_typeof(r->'box'->side) IS DISTINCT FROM 'number' OR (r->'box'->>side)::float8 NOT BETWEEN 0 AND 1));
  IF bad > 0 THEN RAISE EXCEPTION 'scores: % evidence box(es) are not four fractions between 0 and 1', bad; END IF;

  UPDATE "submissions" s SET "rubric_version_id" = sc."version_id" FROM "_scored" sc WHERE sc."submission_id" = s."id";
  GET DIAGNOSTICS n_versioned = ROW_COUNT;

  -- the teacher's marks and notes
  INSERT INTO "criterion_scores" ("id", "submission_id", "criterion_id", "source", "score", "level_index", "comment", "reason", "updated_at")
  SELECT gen_random_uuid()::text, s."id", c."id", 'instructor', m.score,
         CASE WHEN m.score IS NULL THEN NULL ELSE (SELECT l."position" FROM "rubric_levels" l WHERE l."criterion_id" = c."id" ORDER BY abs(l."points" - m.score), l."position" LIMIT 1) END,
         m.comment, NULL, s."updated_at"
  FROM "_scored" sc
       JOIN "submissions" s ON s."id" = sc."submission_id"
       CROSS JOIN LATERAL (
         SELECT jsonb_object_keys(coalesce(s."criterion_scores", '{}'::jsonb)) AS key
         UNION SELECT jsonb_object_keys(coalesce(s."criterion_comments", '{}'::jsonb))
       ) k
       JOIN "rubric_criteria" c ON c."rubric_version_id" = sc."version_id" AND c."criterion_key" = k.key
       CROSS JOIN LATERAL (SELECT (s."criterion_scores"->>k.key)::float8 AS score, s."criterion_comments"->>k.key AS comment) m
  WHERE m.score IS NOT NULL OR m.comment IS NOT NULL;
  GET DIAGNOSTICS n_instructor = ROW_COUNT;

  -- the AI's marks and reasons
  INSERT INTO "criterion_scores" ("id", "submission_id", "criterion_id", "source", "score", "level_index", "comment", "reason", "updated_at")
  SELECT gen_random_uuid()::text, s."id", c."id", 'ai', m.score,
         CASE WHEN m.score IS NULL THEN NULL ELSE (SELECT l."position" FROM "rubric_levels" l WHERE l."criterion_id" = c."id" ORDER BY abs(l."points" - m.score), l."position" LIMIT 1) END,
         NULL, m.reason, s."updated_at"
  FROM "_scored" sc
       JOIN "submissions" s ON s."id" = sc."submission_id"
       CROSS JOIN LATERAL (
         SELECT jsonb_object_keys(coalesce(s."ai_criterion_scores", '{}'::jsonb)) AS key
         UNION SELECT jsonb_object_keys(coalesce(s."ai_evidence", '{}'::jsonb))
       ) k
       JOIN "rubric_criteria" c ON c."rubric_version_id" = sc."version_id" AND c."criterion_key" = k.key
       CROSS JOIN LATERAL (SELECT (s."ai_criterion_scores"->>k.key)::float8 AS score, s."ai_evidence"->k.key->>'reason' AS reason) m
  WHERE m.score IS NOT NULL OR m.reason IS NOT NULL;
  GET DIAGNOSTICS n_ai = ROW_COUNT;

  -- where the AI looked
  INSERT INTO "ai_evidence_refs" ("id", "criterion_score_id", "position", "frame_id", "label", "box_x", "box_y", "box_w", "box_h")
  SELECT gen_random_uuid()::text, cs."id", (t.ord - 1)::integer, f."id", t.ref->>'label',
         (t.ref->'box'->>'x')::float8, (t.ref->'box'->>'y')::float8, (t.ref->'box'->>'w')::float8, (t.ref->'box'->>'h')::float8
  FROM "criterion_scores" cs
       JOIN "rubric_criteria" c ON c."id" = cs."criterion_id"
       JOIN "submissions" s ON s."id" = cs."submission_id"
       CROSS JOIN LATERAL jsonb_array_elements(s."ai_evidence"->c."criterion_key"->'refs') WITH ORDINALITY AS t(ref, ord)
       JOIN "snapshot_frames" f ON f."submission_id" = s."id" AND f."frame_key" = t.ref->>'frameId'
  WHERE cs."source" = 'ai' AND jsonb_typeof(s."ai_evidence"->c."criterion_key"->'refs') = 'array';
  GET DIAGNOSTICS n_refs = ROW_COUNT;

  -- the teacher's calibration levels
  SELECT count(*) INTO bad FROM "calibration_runs" cr WHERE cr."teacher_levels" IS NOT NULL AND jsonb_typeof(cr."teacher_levels") <> 'object';
  IF bad > 0 THEN RAISE EXCEPTION 'calibration: % run(s) have teacher levels that are not an object', bad; END IF;
  SELECT count(*) INTO bad
  FROM "calibration_runs" cr, jsonb_each(coalesce(cr."teacher_levels", '{}'::jsonb)) smp, jsonb_each(CASE WHEN jsonb_typeof(smp.value) = 'object' THEN smp.value ELSE '{}'::jsonb END) lv
  WHERE jsonb_typeof(smp.value) <> 'object' OR jsonb_typeof(lv.value) <> 'number' OR (lv.value)::text::float8 < 0 OR (lv.value)::text::float8 <> floor((lv.value)::text::float8)
     OR NOT EXISTS (
       SELECT 1 FROM "rubric_criteria" c
       WHERE c."criterion_key" = lv.key AND c."rubric_version_id" = (SELECT r."current_version_id" FROM "rubrics" r WHERE r."assignment_id" = cr."assignment_id" ORDER BY r."created_at", r."id" LIMIT 1));
  IF bad > 0 THEN RAISE EXCEPTION 'calibration: % teacher level(s) are not a whole level of 0 or more for a criterion of the assignment''s rubric', bad; END IF;

  INSERT INTO "calibration_teacher_levels" ("run_id", "sample_key", "criterion_id", "level_index")
  SELECT cr."id", smp.key, c."id", (lv.value)::text::float8::integer
  FROM "calibration_runs" cr
       CROSS JOIN LATERAL jsonb_each(coalesce(cr."teacher_levels", '{}'::jsonb)) smp
       CROSS JOIN LATERAL jsonb_each(smp.value) lv
       JOIN "rubric_criteria" c ON c."criterion_key" = lv.key AND c."rubric_version_id" = (SELECT r."current_version_id" FROM "rubrics" r WHERE r."assignment_id" = cr."assignment_id" ORDER BY r."created_at", r."id" LIMIT 1);
  GET DIAGNOSTICS n_levels = ROW_COUNT;

  RAISE NOTICE 'scores: % submission(s) tied to a rubric version; % instructor row(s), % AI row(s), % evidence reference(s); % calibration level(s)', n_versioned, n_instructor, n_ai, n_refs, n_levels;
END $$;

DROP TABLE "_scored";

-- AlterTable
ALTER TABLE "submissions" DROP COLUMN "criterion_scores", DROP COLUMN "criterion_comments", DROP COLUMN "ai_criterion_scores", DROP COLUMN "ai_evidence";
ALTER TABLE "calibration_runs" DROP COLUMN "teacher_levels";
