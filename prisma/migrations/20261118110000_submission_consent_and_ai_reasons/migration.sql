-- Submissions (18/11/2569):
-- - external_use_consent goes: nothing reads it, no page lets a student give it, and the AI that will really be used does not
--   ask for it. (How many rows had it set: a NOTICE.) A client that still sends externalUseConsent is accepted and ignored.
-- - ai_criterion_reasons (jsonb, null): why the AI gave each criterion its mark, { [criterionId]: text }, next to
--   ai_criterion_scores. Staff-only like the AI's scores; cleared when a student resubmits.

DO $$
DECLARE consented integer;
BEGIN
  SELECT count(*) INTO consented FROM "submissions" WHERE "external_use_consent";
  RAISE NOTICE 'submissions: dropping external_use_consent (% row(s) had it set)', consented;
END $$;

ALTER TABLE "submissions" DROP COLUMN "external_use_consent";
ALTER TABLE "submissions" ADD COLUMN "ai_criterion_reasons" JSONB;
