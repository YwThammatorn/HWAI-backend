-- Rubrics as versions with criteria as rows (11/2569; advisor: the criteria of a rubric were jsonb, so nothing could be asked of
-- them, and after a rubric was edited nobody could tell which criteria an old score was given against).
-- rubrics.criteria (jsonb array of { id, name, description, maxPoints, weight, levels: [{ label, description }], cloIds? }) becomes
--   rubric_versions   one row per version of a rubric (version_no 1, 2, ...); rubrics.current_version_id is the one in use
--   rubric_criteria   one row per criterion of a version, in order; criterion_key is the id the frontend uses (the key of
--                     criterionScores / aiCriterionScores / cloIds in the API), unique inside a version, the same across versions
--   rubric_levels     one row per level, best first; points = what a mark at that level is worth, max_points x (n-1-i)/(n-1) rounded
--   criterion_clos    the CLOs a criterion measures (cloIds), replacing the ids in the json
-- Every existing rubric becomes version 1. A criterion that is not well formed, a repeated criterion id inside a rubric, or a
-- cloId that is not a CLO of the rubric's course stops the migration (RAISE EXCEPTION). How many rows were made: NOTICEs.
-- clos.pass_threshold (default 0.6): a student passes a CLO when their marks on its criteria reach this share of the points.

-- AlterTable
ALTER TABLE "clos" ADD COLUMN "pass_threshold" DOUBLE PRECISION NOT NULL DEFAULT 0.6;
ALTER TABLE "clos" ADD CONSTRAINT "clos_pass_threshold_check" CHECK ("pass_threshold" >= 0 AND "pass_threshold" <= 1);

-- AlterTable
ALTER TABLE "rubrics" ADD COLUMN "current_version_id" TEXT;

-- CreateTable
CREATE TABLE "rubric_versions" (
    "id" TEXT NOT NULL,
    "rubric_id" TEXT NOT NULL,
    "version_no" INTEGER NOT NULL,
    "created_by_user_id" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rubric_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rubric_criteria" (
    "id" TEXT NOT NULL,
    "rubric_version_id" TEXT NOT NULL,
    "criterion_key" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "max_points" DOUBLE PRECISION NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "rubric_criteria_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rubric_levels" (
    "id" TEXT NOT NULL,
    "criterion_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "points" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "rubric_levels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "criterion_clos" (
    "criterion_id" TEXT NOT NULL,
    "clo_id" TEXT NOT NULL,

    CONSTRAINT "criterion_clos_pkey" PRIMARY KEY ("criterion_id","clo_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rubric_versions_rubric_id_version_no_key" ON "rubric_versions"("rubric_id", "version_no");
CREATE UNIQUE INDEX "rubric_criteria_rubric_version_id_criterion_key_key" ON "rubric_criteria"("rubric_version_id", "criterion_key");
CREATE UNIQUE INDEX "rubric_criteria_rubric_version_id_position_key" ON "rubric_criteria"("rubric_version_id", "position");
CREATE UNIQUE INDEX "rubric_levels_criterion_id_position_key" ON "rubric_levels"("criterion_id", "position");
CREATE INDEX "criterion_clos_clo_id_idx" ON "criterion_clos"("clo_id");

-- AddForeignKey
ALTER TABLE "rubrics" ADD CONSTRAINT "rubrics_current_version_id_fkey" FOREIGN KEY ("current_version_id") REFERENCES "rubric_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_rubric_id_fkey" FOREIGN KEY ("rubric_id") REFERENCES "rubrics"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "rubric_criteria" ADD CONSTRAINT "rubric_criteria_rubric_version_id_fkey" FOREIGN KEY ("rubric_version_id") REFERENCES "rubric_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "rubric_levels" ADD CONSTRAINT "rubric_levels_criterion_id_fkey" FOREIGN KEY ("criterion_id") REFERENCES "rubric_criteria"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "criterion_clos" ADD CONSTRAINT "criterion_clos_criterion_id_fkey" FOREIGN KEY ("criterion_id") REFERENCES "rubric_criteria"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "criterion_clos" ADD CONSTRAINT "criterion_clos_clo_id_fkey" FOREIGN KEY ("clo_id") REFERENCES "clos"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Business rules
ALTER TABLE "rubric_versions" ADD CONSTRAINT "rubric_versions_version_no_check" CHECK ("version_no" >= 1);
ALTER TABLE "rubric_criteria" ADD CONSTRAINT "rubric_criteria_values_check" CHECK ("position" >= 0 AND "max_points" >= 0 AND "weight" >= 0);
ALTER TABLE "rubric_levels" ADD CONSTRAINT "rubric_levels_values_check" CHECK ("position" >= 0 AND "points" >= 0);

DO $$
DECLARE bad integer; n_versions integer; n_criteria integer; n_levels integer; n_clos integer;
BEGIN
  -- every criterion: an object with a non-empty id, a name, numeric maxPoints / weight >= 0 and a levels array of { label }
  SELECT count(*) INTO bad
  FROM "rubrics" r, jsonb_array_elements(CASE WHEN jsonb_typeof(r."criteria") = 'array' THEN r."criteria" ELSE '[]'::jsonb END) c
  WHERE jsonb_typeof(c) <> 'object' OR coalesce(c->>'id', '') = '' OR c->>'name' IS NULL
     OR jsonb_typeof(c->'maxPoints') IS DISTINCT FROM 'number' OR (c->>'maxPoints')::float8 < 0
     OR jsonb_typeof(c->'weight') IS DISTINCT FROM 'number' OR (c->>'weight')::float8 < 0
     OR jsonb_typeof(c->'levels') IS DISTINCT FROM 'array';
  IF bad > 0 THEN RAISE EXCEPTION 'rubrics: % criterion(s) are not { id, name, maxPoints >= 0, weight >= 0, levels: [...] }', bad; END IF;

  SELECT count(*) INTO bad FROM "rubrics" r WHERE jsonb_typeof(r."criteria") <> 'array';
  IF bad > 0 THEN RAISE EXCEPTION 'rubrics: % rubric(s) have criteria that are not an array', bad; END IF;

  SELECT count(*) INTO bad
  FROM "rubrics" r, jsonb_array_elements(r."criteria") c, jsonb_array_elements(c->'levels') l
  WHERE jsonb_typeof(l) <> 'object' OR l->>'label' IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION 'rubrics: % level(s) have no label', bad; END IF;

  SELECT count(*) INTO bad FROM (
    SELECT r."id", c->>'id' FROM "rubrics" r, jsonb_array_elements(r."criteria") c GROUP BY 1, 2 HAVING count(*) > 1
  ) d;
  IF bad > 0 THEN RAISE EXCEPTION 'rubrics: % criterion id(s) are repeated inside one rubric', bad; END IF;

  -- cloIds must be CLOs of the course the rubric is in
  SELECT count(*) INTO bad
  FROM "rubrics" r JOIN "assignments" a ON a."id" = r."assignment_id",
       jsonb_array_elements(r."criteria") c, jsonb_array_elements_text(CASE WHEN jsonb_typeof(c->'cloIds') = 'array' THEN c->'cloIds' ELSE '[]'::jsonb END) k
  WHERE NOT EXISTS (SELECT 1 FROM "clos" o WHERE o."id" = k AND o."course_id" = a."course_id");
  IF bad > 0 THEN RAISE EXCEPTION 'rubrics: % cloId(s) are not CLOs of the rubric''s course', bad; END IF;

  -- version 1 of every rubric
  INSERT INTO "rubric_versions" ("id", "rubric_id", "version_no", "created_by_user_id", "created_at")
  SELECT gen_random_uuid()::text, r."id", 1, NULL, r."created_at" FROM "rubrics" r;
  GET DIAGNOSTICS n_versions = ROW_COUNT;

  UPDATE "rubrics" r SET "current_version_id" = v."id" FROM "rubric_versions" v WHERE v."rubric_id" = r."id" AND v."version_no" = 1;

  INSERT INTO "rubric_criteria" ("id", "rubric_version_id", "criterion_key", "position", "name", "description", "max_points", "weight")
  SELECT gen_random_uuid()::text, v."id", t.c->>'id', (t.ord - 1)::integer, t.c->>'name', coalesce(t.c->>'description', ''),
         (t.c->>'maxPoints')::float8, (t.c->>'weight')::float8
  FROM "rubrics" r JOIN "rubric_versions" v ON v."rubric_id" = r."id" AND v."version_no" = 1,
       jsonb_array_elements(r."criteria") WITH ORDINALITY AS t(c, ord);
  GET DIAGNOSTICS n_criteria = ROW_COUNT;

  INSERT INTO "rubric_levels" ("id", "criterion_id", "position", "label", "description", "points")
  SELECT gen_random_uuid()::text, k."id", (l.ord - 1)::integer, l.lv->>'label', coalesce(l.lv->>'description', ''),
         CASE WHEN jsonb_array_length(t.c->'levels') <= 1 THEN k."max_points"
              ELSE round((k."max_points"::numeric * (jsonb_array_length(t.c->'levels') - l.ord)::numeric / (jsonb_array_length(t.c->'levels') - 1)::numeric))::float8 END
  FROM "rubrics" r JOIN "rubric_versions" v ON v."rubric_id" = r."id" AND v."version_no" = 1,
       jsonb_array_elements(r."criteria") AS t(c),
       LATERAL (SELECT k2.* FROM "rubric_criteria" k2 WHERE k2."rubric_version_id" = v."id" AND k2."criterion_key" = t.c->>'id') k,
       jsonb_array_elements(t.c->'levels') WITH ORDINALITY AS l(lv, ord);
  GET DIAGNOSTICS n_levels = ROW_COUNT;

  INSERT INTO "criterion_clos" ("criterion_id", "clo_id")
  SELECT DISTINCT k."id", x.clo
  FROM "rubrics" r JOIN "rubric_versions" v ON v."rubric_id" = r."id" AND v."version_no" = 1,
       jsonb_array_elements(r."criteria") AS t(c),
       LATERAL (SELECT k2.* FROM "rubric_criteria" k2 WHERE k2."rubric_version_id" = v."id" AND k2."criterion_key" = t.c->>'id') k,
       LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(t.c->'cloIds') = 'array' THEN t.c->'cloIds' ELSE '[]'::jsonb END) AS x(clo);
  GET DIAGNOSTICS n_clos = ROW_COUNT;

  RAISE NOTICE 'rubrics: % rubric(s) -> % version(s), % criteria, % level(s), % CLO link(s)', n_versions, n_versions, n_criteria, n_levels, n_clos;
END $$;

-- AlterTable
ALTER TABLE "rubrics" DROP COLUMN "criteria";
