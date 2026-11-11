-- Views for the two questions the advisor said the old schema could not answer (11/2569), plus the one a thesis defence asks next:
--   v_criterion_agreement      how well the AI and the teacher agree, per criterion (per assignment, rubric and criterion key; versions
--                              of a rubric are pooled by criterion_key): marks pairs, exact level matches, mean absolute difference
--   v_clo_attainment           per CLO and assignment: the students graded on criteria linked to that CLO and how many passed it
--   v_clo_attainment_course    the same per CLO over the whole course (a student's marks on that CLO's criteria added up across assignments)
-- A student passes a CLO when the instructor marks on the criteria linked to it reach clos.pass_threshold of the points those criteria
-- are worth. Only graded submissions with an instructor mark count. Example queries are in the README.

CREATE VIEW "v_criterion_agreement" AS
SELECT
  a."course_id",
  a."id" AS "assignment_id",
  r."id" AS "rubric_id",
  c."criterion_key",
  (array_agg(c."name" ORDER BY v."version_no" DESC))[1] AS "criterion_name",
  count(*) AS "pairs",
  count(*) FILTER (WHERE ai."level_index" IS NOT NULL AND ins."level_index" IS NOT NULL) AS "level_pairs",
  count(*) FILTER (WHERE ai."level_index" = ins."level_index") AS "exact_level_matches",
  round((count(*) FILTER (WHERE ai."level_index" = ins."level_index"))::numeric
        / NULLIF(count(*) FILTER (WHERE ai."level_index" IS NOT NULL AND ins."level_index" IS NOT NULL), 0), 4) AS "exact_level_match_rate",
  round(avg(abs(ai."score" - ins."score"))::numeric, 4) AS "mean_abs_diff_points",
  round(avg(abs(ai."level_index" - ins."level_index"))::numeric, 4) AS "mean_abs_diff_levels"
FROM "criterion_scores" ai
JOIN "criterion_scores" ins
  ON ins."submission_id" = ai."submission_id" AND ins."criterion_id" = ai."criterion_id" AND ins."source" = 'instructor'
JOIN "rubric_criteria" c ON c."id" = ai."criterion_id"
JOIN "rubric_versions" v ON v."id" = c."rubric_version_id"
JOIN "rubrics" r ON r."id" = v."rubric_id"
JOIN "assignments" a ON a."id" = r."assignment_id"
WHERE ai."source" = 'ai' AND ai."score" IS NOT NULL AND ins."score" IS NOT NULL
GROUP BY a."course_id", a."id", r."id", c."criterion_key";

CREATE VIEW "v_clo_attainment" AS
WITH "per_student" AS (
  SELECT o."id" AS "clo_id", o."course_id", o."code", o."pass_threshold", s."assignment_id", s."student_id",
         sum(cs."score") AS "points", sum(c."max_points") AS "max_points"
  FROM "clos" o
  JOIN "criterion_clos" cc ON cc."clo_id" = o."id"
  JOIN "rubric_criteria" c ON c."id" = cc."criterion_id"
  JOIN "criterion_scores" cs ON cs."criterion_id" = c."id" AND cs."source" = 'instructor' AND cs."score" IS NOT NULL
  JOIN "submissions" s ON s."id" = cs."submission_id" AND s."status" = 'graded'
  GROUP BY o."id", o."course_id", o."code", o."pass_threshold", s."assignment_id", s."student_id"
)
SELECT
  "clo_id", "course_id", "code" AS "clo_code", "assignment_id",
  count(*) AS "students",
  count(*) FILTER (WHERE "max_points" > 0 AND "points" >= "pass_threshold" * "max_points") AS "passed",
  round(100.0 * count(*) FILTER (WHERE "max_points" > 0 AND "points" >= "pass_threshold" * "max_points") / count(*), 1) AS "pass_pct"
FROM "per_student"
GROUP BY "clo_id", "course_id", "code", "assignment_id";

CREATE VIEW "v_clo_attainment_course" AS
WITH "per_student" AS (
  SELECT o."id" AS "clo_id", o."course_id", o."code", o."pass_threshold", s."student_id",
         sum(cs."score") AS "points", sum(c."max_points") AS "max_points"
  FROM "clos" o
  JOIN "criterion_clos" cc ON cc."clo_id" = o."id"
  JOIN "rubric_criteria" c ON c."id" = cc."criterion_id"
  JOIN "criterion_scores" cs ON cs."criterion_id" = c."id" AND cs."source" = 'instructor' AND cs."score" IS NOT NULL
  JOIN "submissions" s ON s."id" = cs."submission_id" AND s."status" = 'graded'
  GROUP BY o."id", o."course_id", o."code", o."pass_threshold", s."student_id"
)
SELECT
  "clo_id", "course_id", "code" AS "clo_code",
  count(*) AS "students",
  count(*) FILTER (WHERE "max_points" > 0 AND "points" >= "pass_threshold" * "max_points") AS "passed",
  round(100.0 * count(*) FILTER (WHERE "max_points" > 0 AND "points" >= "pass_threshold" * "max_points") / count(*), 1) AS "pass_pct"
FROM "per_student"
GROUP BY "clo_id", "course_id", "code";
