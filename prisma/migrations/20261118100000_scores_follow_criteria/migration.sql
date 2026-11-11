-- The totals follow the per-criterion marks (18/11/2569): the server now sets submissions.instructor_score to the sum of
-- criterion_scores and submissions.ai_score to the sum of ai_criterion_scores whenever those are present, so the two can
-- never disagree. This brings existing rows in line (data only, no schema change). Work with no criterion marks (an exam,
-- work graded by hand with no rubric) keeps the total it has. How many rows changed: a NOTICE each.

DO $$
DECLARE fixed_instructor integer; fixed_ai integer;
BEGIN
  UPDATE "submissions" s
  SET "instructor_score" = t.total, "updated_at" = CURRENT_TIMESTAMP
  FROM (
    SELECT sub."id", ROUND(SUM(e.value::text::float8)::numeric, 6)::float8 AS total
    FROM "submissions" sub, jsonb_each(sub."criterion_scores") e
    WHERE jsonb_typeof(sub."criterion_scores") = 'object' AND jsonb_typeof(e.value) = 'number'
    GROUP BY sub."id"
  ) t
  WHERE s."id" = t."id" AND s."instructor_score" IS DISTINCT FROM t.total;
  GET DIAGNOSTICS fixed_instructor = ROW_COUNT;

  UPDATE "submissions" s
  SET "ai_score" = t.total, "updated_at" = CURRENT_TIMESTAMP
  FROM (
    SELECT sub."id", ROUND(SUM(e.value::text::float8)::numeric, 6)::float8 AS total
    FROM "submissions" sub, jsonb_each(sub."ai_criterion_scores") e
    WHERE jsonb_typeof(sub."ai_criterion_scores") = 'object' AND jsonb_typeof(e.value) = 'number'
    GROUP BY sub."id"
  ) t
  WHERE s."id" = t."id" AND s."ai_score" IS DISTINCT FROM t.total;
  GET DIAGNOSTICS fixed_ai = ROW_COUNT;

  RAISE NOTICE 'submissions: instructor_score changed on % row(s), ai_score changed on % row(s)', fixed_instructor, fixed_ai;
END $$;
