-- Evidence for the AI's marks (11/11/2569; HWAI-frontend API_CONTRACT "Evidence for the AI's marks"):
-- - submissions.ai_criterion_reasons (jsonb { [criterionId]: text }) becomes submissions.ai_evidence
--   (jsonb { [criterionId]: { reason, refs: [{ frameId, label?, box?: { x, y, w, h } }] } }): every old text becomes the
--   reason, with no refs (the old marks pointed at no frame). How many rows were converted: a NOTICE.
-- - submissions.snapshot (jsonb, null): { takenAt, sourceUrl?, frames: [{ id, name, image }] } — the frozen copy of the linked
--   design as it was when handed in. It stays on a regrade and is cleared by a resubmission. Nothing fills it yet on the
--   server (taking the copy from Figma needs a token); staff can write it.

ALTER TABLE "submissions" ADD COLUMN "ai_evidence" JSONB;
ALTER TABLE "submissions" ADD COLUMN "snapshot" JSONB;

DO $$
DECLARE converted integer;
BEGIN
  UPDATE "submissions"
  SET "ai_evidence" = (
    SELECT COALESCE(jsonb_object_agg(e.key, jsonb_build_object('reason', e.value #>> '{}', 'refs', '[]'::jsonb)), '{}'::jsonb)
    FROM jsonb_each("ai_criterion_reasons") AS e
  )
  WHERE "ai_criterion_reasons" IS NOT NULL AND jsonb_typeof("ai_criterion_reasons") = 'object';
  GET DIAGNOSTICS converted = ROW_COUNT;
  RAISE NOTICE 'submissions: ai_criterion_reasons -> ai_evidence (% row(s) converted)', converted;
END $$;

ALTER TABLE "submissions" DROP COLUMN "ai_criterion_reasons";
