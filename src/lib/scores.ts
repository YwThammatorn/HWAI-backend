// A submission's marks as rows (tables criterion_scores and ai_evidence_refs) and the history of every change (score_changes).
// The API keeps the frontend's shape: criterionScores / aiCriterionScores / criterionComments are records keyed by the criterion's id (its
// criterion_key), aiEvidence is { [key]: { reason, refs } }. This module turns the records a client sends into rows and the rows back,
// works the totals out, and writes the history in the same transaction as the change.
import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "./http.js";
import { gradingRubricOf, levelFor, type GradingRubric } from "./rubrics.js";

type Tx = Prisma.TransactionClient;
type ChangeSource = "ai" | "instructor" | "csvImport" | "latePenalty" | "resubmissionReset" | "rubricRestart";

// ── The API shape ────────────────────────────────────────────────────────────

/** Points per criterion: every value a number of at least 0. */
export const criterionPoints = z.record(z.string(), z.number().min(0));
/** The instructor's note per criterion. */
export const criterionNotes = z.record(z.string(), z.string());
const fraction = z.number().min(0).max(1);
export const evidenceRef = z.object({
  frameId: z.string().min(1),
  label: z.string().max(500).optional(),
  box: z.object({ x: fraction, y: fraction, w: fraction, h: fraction }).optional(),
});
/** Why the AI gave each criterion its mark, and where in the work it looked (a box is fractions 0..1 of the frame). */
export const aiEvidenceSchema = z.record(z.string(), z.object({ reason: z.string().max(2000), refs: z.array(evidenceRef).max(100) }));
export type AiEvidence = z.infer<typeof aiEvidenceSchema>;

export interface CriterionData {
  criterionScores?: Record<string, number> | null;
  criterionComments?: Record<string, string> | null;
  aiCriterionScores?: Record<string, number> | null;
  aiEvidence?: AiEvidence | null;
}
const FIELDS = ["criterionScores", "criterionComments", "aiCriterionScores", "aiEvidence"] as const;

const hasKeys = (v: unknown): boolean => typeof v === "object" && v !== null && Object.keys(v).length > 0;
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

// ── Reading ──────────────────────────────────────────────────────────────────

/** `include` that loads a submission's marks, with the criterion key and the frames the evidence points at. */
export const withScores = {
  criterionScores: {
    orderBy: { criterion: { position: "asc" } },
    include: {
      criterion: { select: { criterionKey: true } },
      refs: { orderBy: { position: "asc" }, include: { frame: { select: { frameKey: true } } } },
    },
  },
} as const;

type ScoreRow = {
  source: "ai" | "instructor";
  score: number | null;
  comment: string | null;
  reason: string | null;
  criterion: { criterionKey: string };
  refs: { label: string | null; boxX: number | null; boxY: number | null; boxW: number | null; boxH: number | null; frame: { frameKey: string } }[];
};

/** The four records of the API, built from the rows (a record with nothing in it is left out). */
export function toCriterionData(rows: ScoreRow[]) {
  const record = <T>(pick: (r: ScoreRow) => T | null, source: ScoreRow["source"]) => {
    const out: Record<string, T> = {};
    for (const r of rows) {
      if (r.source !== source) continue;
      const v = pick(r);
      if (v !== null) out[r.criterion.criterionKey] = v;
    }
    return Object.keys(out).length > 0 ? out : null;
  };
  return {
    criterionScores: record((r) => r.score, "instructor"),
    criterionComments: record((r) => r.comment, "instructor"),
    aiCriterionScores: record((r) => r.score, "ai"),
    aiEvidence: record(
      (r) =>
        r.reason === null && r.refs.length === 0
          ? null
          : {
              reason: r.reason ?? "",
              refs: r.refs.map((x) => ({
                frameId: x.frame.frameKey,
                ...(x.label !== null && { label: x.label }),
                ...(x.boxX !== null && { box: { x: x.boxX, y: x.boxY as number, w: x.boxW as number, h: x.boxH as number } }),
              })),
            },
      "ai",
    ),
  };
}

// ── Writing ──────────────────────────────────────────────────────────────────

export interface AppliedTotals {
  /** What the submission's totals become: the sum of the rows when there are marks, else what the client sent (undefined = untouched). */
  instructorScore: number | null | undefined;
  aiScore: number | null | undefined;
}

interface ApplyArgs {
  submissionId: string;
  assignmentId: string;
  actorUserId: string | null;
  /** Where changes of the instructor's marks are said to come from (csvImport for a staff-created submission). */
  source?: Extract<ChangeSource, "instructor" | "csvImport">;
  data: CriterionData;
  /** The totals the client sent (used when there are no marks to add up). */
  client: { instructorScore?: number | null; aiScore?: number | null };
  /** Write score_changes rows (not for the seed). */
  log?: boolean;
  /** The assignment's rubricRestartedAt is set: marks cleared now are recorded as rubricRestart, not as the grader's change. */
  restarted?: boolean;
}

interface Existing {
  id: string;
  criterionId: string;
  source: "ai" | "instructor";
  score: number | null;
  levelIndex: number | null;
  comment: string | null;
  reason: string | null;
  criterion: { criterionKey: string; rubricVersionId: string };
}

/** Writes one history row. A change that changes nothing is not a change. */
async function logChange(
  tx: Tx,
  a: { submissionId: string; actorUserId: string | null; source: ChangeSource; criterionId?: string | null; criterionKey?: string | null; reason?: string },
  old: { score: number | null; level: number | null },
  next: { score: number | null; level: number | null },
) {
  if (old.score === next.score && old.level === next.level) return;
  await tx.scoreChange.create({
    data: {
      submissionId: a.submissionId,
      criterionId: a.criterionId ?? null,
      criterionKey: a.criterionKey ?? null,
      source: a.source,
      changedByUserId: a.actorUserId,
      oldScore: old.score,
      newScore: next.score,
      oldLevel: old.level,
      newLevel: next.level,
      reason: a.reason ?? null,
    },
  });
}

/** Records a change of a submission's total (not of a criterion). */
export async function logTotalChange(
  tx: Tx,
  a: { submissionId: string; actorUserId: string | null; source: ChangeSource; reason?: string },
  old: number | null,
  next: number | null,
) {
  await logChange(tx, a, { score: old, level: null }, { score: next, level: null });
}

/**
 * Applies the per-criterion records of a request to a submission: the rows are made equal to what was sent (a record that was not sent
 * is left alone; null or {} clears it), against the current version of the assignment's rubric, and every change of a mark goes to
 * score_changes. A criterion the rubric does not have is a 400, and so is a mark on an assignment with no rubric. When marks are
 * written and the submission was on an older version of the rubric, it moves to the current one (its other marks are carried over by
 * criterion key; those with no counterpart are dropped).
 */
export async function applyCriterionData(tx: Tx, args: ApplyArgs): Promise<AppliedTotals> {
  const { submissionId, data, client } = args;
  const log = args.log !== false;
  const touched = FIELDS.filter((f) => f in data && data[f] !== undefined);
  const existing = (await tx.criterionScore.findMany({
    where: { submissionId },
    include: { criterion: { select: { criterionKey: true, rubricVersionId: true } } },
  })) as Existing[];
  const writes = touched.some((f) => hasKeys(data[f]));
  let rubric: GradingRubric | null = null;
  if (writes) {
    rubric = await gradingRubricOf(tx, args.assignmentId);
    if (!rubric) throw new HttpError(400, "This assignment has no rubric, so there are no criteria to mark");
    const unknown = [...new Set(touched.flatMap((f) => Object.keys((data[f] as object | null) ?? {})))].filter((k) => !rubric!.criteria.has(k));
    if (unknown.length > 0) throw new HttpError(400, `Unknown criterion: ${unknown.join(", ")}`);
  }

  // Which criterion a row belongs to now (its own, or — after a move to a newer rubric version — the counterpart by key).
  const sub = await tx.submission.findUniqueOrThrow({ where: { id: submissionId }, select: { rubricVersionId: true } });
  const live = new Map<string, Existing>(); // by `${source}:${key}`
  for (const e of existing) live.set(`${e.source}:${e.criterion.criterionKey}`, e);
  const sourceOfChange = args.source ?? "instructor";
  if (rubric && sub.rubricVersionId !== rubric.versionId) {
    for (const e of existing) {
      const next = rubric.criteria.get(e.criterion.criterionKey);
      const logAs = { submissionId, actorUserId: args.actorUserId, source: "rubricRestart" as const, criterionKey: e.criterion.criterionKey };
      if (!next) {
        if (log && e.score !== null) await logChange(tx, { ...logAs, criterionId: null, reason: "criterion is not in the current rubric" }, { score: e.score, level: e.levelIndex }, { score: null, level: null });
        await tx.criterionScore.delete({ where: { id: e.id } });
        live.delete(`${e.source}:${e.criterion.criterionKey}`);
        continue;
      }
      const level = e.score === null ? null : levelFor(next.levelPoints, e.score);
      await tx.criterionScore.update({ where: { id: e.id }, data: { criterionId: next.id, levelIndex: level } });
      if (log && e.score !== null) await logChange(tx, { ...logAs, criterionId: next.id }, { score: e.score, level: e.levelIndex }, { score: e.score, level });
      live.set(`${e.source}:${e.criterion.criterionKey}`, { ...e, criterionId: next.id, levelIndex: level, criterion: { ...e.criterion, rubricVersionId: rubric.versionId } });
    }
  }

  // The criterion row a key means for this submission: the one the existing marks use, else the current version's.
  const criterionOf = (key: string): GradingCriterion | { id: string; levelPoints: number[] } => {
    const known = [...live.values()].find((e) => e.criterion.criterionKey === key);
    if (rubric) {
      const c = rubric.criteria.get(key);
      if (c) return c;
    }
    if (known) return { id: known.criterionId, levelPoints: [] };
    throw new HttpError(400, `Unknown criterion: ${key}`);
  };
  type GradingCriterion = { id: string; levelPoints: number[] };

  // Frames the evidence may point at: those of this submission's snapshot.
  let frames: Map<string, string> | null = null;
  const frameId = async (key: string) => {
    frames ??= new Map((await tx.snapshotFrame.findMany({ where: { submissionId }, select: { id: true, frameKey: true } })).map((f) => [f.frameKey, f.id]));
    const id = frames.get(key);
    if (!id) throw new HttpError(400, `Evidence points at frame "${key}", which is not in this submission's snapshot`);
    return id;
  };

  const touchRow = async (
    source: "ai" | "instructor",
    key: string,
    next: { score: number | null; comment: string | null; reason: string | null },
    changeSourceIn: ChangeSource,
  ) => {
    let changeSource = changeSourceIn;
    const row = live.get(`${source}:${key}`);
    if (next.score === null && next.comment === null && next.reason === null) {
      if (row) {
        if (args.restarted) changeSource = "rubricRestart";
        if (log && row.score !== null) await logChange(tx, { submissionId, actorUserId: args.actorUserId, source: changeSource, criterionId: row.criterionId, criterionKey: key }, { score: row.score, level: row.levelIndex }, { score: null, level: null });
        await tx.criterionScore.delete({ where: { id: row.id } });
        live.delete(`${source}:${key}`);
      }
      return null;
    }
    const c = criterionOf(key);
    if (args.restarted && next.score === null) changeSource = "rubricRestart";
    const level = next.score === null ? null : levelFor(c.levelPoints, next.score);
    const old = { score: row?.score ?? null, level: row?.levelIndex ?? null };
    let id: string;
    if (row) {
      await tx.criterionScore.update({ where: { id: row.id }, data: { score: next.score, levelIndex: level, comment: next.comment, reason: next.reason } });
      id = row.id;
    } else {
      id = (await tx.criterionScore.create({ data: { submissionId, criterionId: c.id, source, score: next.score, levelIndex: level, comment: next.comment, reason: next.reason } })).id;
    }
    if (log) await logChange(tx, { submissionId, actorUserId: args.actorUserId, source: changeSource, criterionId: c.id, criterionKey: key }, old, { score: next.score, level });
    live.set(`${source}:${key}`, { id, criterionId: c.id, source, score: next.score, levelIndex: level, comment: next.comment, reason: next.reason, criterion: { criterionKey: key, rubricVersionId: rubric?.versionId ?? sub.rubricVersionId ?? "" } });
    return id;
  };

  const keysOf = (source: "ai" | "instructor") => [...live.values()].filter((e) => e.source === source).map((e) => e.criterion.criterionKey);

  // The instructor's marks and notes.
  if ("criterionScores" in data || "criterionComments" in data) {
    const scores = data.criterionScores;
    const notes = data.criterionComments;
    const keys = new Set([...keysOf("instructor"), ...Object.keys(scores ?? {}), ...Object.keys(notes ?? {})]);
    for (const key of keys) {
      const row = live.get(`instructor:${key}`);
      await touchRow(
        "instructor",
        key,
        {
          score: scores !== undefined ? (scores?.[key] ?? null) : (row?.score ?? null),
          comment: notes !== undefined ? (notes?.[key] ?? null) : (row?.comment ?? null),
          reason: null,
        },
        sourceOfChange,
      );
    }
  }

  // The AI's marks, reasons and where it looked.
  if ("aiCriterionScores" in data || "aiEvidence" in data) {
    const scores = data.aiCriterionScores;
    const evidence = data.aiEvidence;
    const clearing = "aiCriterionScores" in data && !hasKeys(scores) && evidence === undefined; // the AI's marks cleared take their evidence with them
    const keys = new Set([...keysOf("ai"), ...Object.keys(scores ?? {}), ...Object.keys(evidence ?? {})]);
    for (const key of keys) {
      const row = live.get(`ai:${key}`);
      const id = await touchRow(
        "ai",
        key,
        {
          score: scores !== undefined ? (scores?.[key] ?? null) : (row?.score ?? null),
          comment: null,
          reason: clearing ? null : evidence !== undefined ? (evidence?.[key]?.reason ?? null) : (row?.reason ?? null),
        },
        "ai",
      );
      if (id && evidence !== undefined) {
        await tx.aiEvidenceRef.deleteMany({ where: { criterionScoreId: id } });
        const refs = evidence?.[key]?.refs ?? [];
        for (const [position, ref] of refs.entries()) {
          await tx.aiEvidenceRef.create({
            data: {
              criterionScoreId: id,
              position,
              frameId: await frameId(ref.frameId),
              label: ref.label ?? null,
              boxX: ref.box?.x ?? null,
              boxY: ref.box?.y ?? null,
              boxW: ref.box?.w ?? null,
              boxH: ref.box?.h ?? null,
            },
          });
        }
      } else if (id && clearing) {
        await tx.aiEvidenceRef.deleteMany({ where: { criterionScoreId: id } });
      }
    }
  }

  // Totals follow the marks; which version the submission is graded with follows whether it has any.
  const rowsLeft = [...live.values()];
  const sum = (source: "ai" | "instructor") => {
    const scores = rowsLeft.filter((e) => e.source === source && e.score !== null).map((e) => e.score as number);
    return scores.length > 0 ? round6(scores.reduce((a, b) => a + b, 0)) : null;
  };
  const versionNow = rowsLeft.length === 0 ? null : (rubric?.versionId ?? sub.rubricVersionId);
  if (touched.length > 0 && versionNow !== sub.rubricVersionId) await tx.submission.update({ where: { id: submissionId }, data: { rubricVersionId: versionNow } });
  const instructorSum = sum("instructor");
  const aiSum = sum("ai");
  return {
    instructorScore: instructorSum ?? client.instructorScore,
    aiScore: aiSum ?? client.aiScore,
  };
}

/**
 * A student handed in again: the earlier result goes — every mark (with its evidence), the totals are cleared by the caller — and the
 * history says so. The snapshot goes with the old work as well (the caller deletes it).
 */
export async function resetScores(tx: Tx, args: { submissionId: string; actorUserId: string | null; oldInstructor: number | null; oldAi: number | null }) {
  const rows = await tx.criterionScore.findMany({
    where: { submissionId: args.submissionId },
    include: { criterion: { select: { criterionKey: true } } },
  });
  const why = "the student handed in again";
  for (const r of rows) {
    if (r.score === null) continue;
    await logChange(
      tx,
      { submissionId: args.submissionId, actorUserId: args.actorUserId, source: "resubmissionReset", criterionId: r.criterionId, criterionKey: r.criterion.criterionKey, reason: why },
      { score: r.score, level: r.levelIndex },
      { score: null, level: null },
    );
  }
  await tx.criterionScore.deleteMany({ where: { submissionId: args.submissionId } });
  await tx.submission.update({ where: { id: args.submissionId }, data: { rubricVersionId: null } });
  await logTotalChange(tx, { submissionId: args.submissionId, actorUserId: args.actorUserId, source: "resubmissionReset", reason: why }, args.oldInstructor, null);
  await logTotalChange(tx, { submissionId: args.submissionId, actorUserId: args.actorUserId, source: "resubmissionReset", reason: why }, args.oldAi, null);
}
