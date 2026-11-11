// Rubrics as versions, their criteria as rows (tables rubric_versions, rubric_criteria, rubric_levels, criterion_clos).
// The API keeps the frontend's shape — rubric.criteria is an array, a criterion's id is its criterion_key, cloIds is a list — and
// this module turns that into rows and back.
//
// Versions: a version that graded work has been done with is never edited. Changing the criteria of a rubric whose current version is
// in use makes a new version (copy + change) and points rubrics.current_version_id at it; until something is graded with it, the
// current version is edited in place. A change of the rubric name or sourceRubricId never makes a version.
import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { HttpError } from "./http.js";

type Tx = Prisma.TransactionClient;

// ── The API shape ────────────────────────────────────────────────────────────

export const criterionSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string(),
  maxPoints: z.number().min(0),
  weight: z.number().min(0),
  levels: z.array(z.object({ label: z.string(), description: z.string() })),
  cloIds: z.array(z.string().min(1)).optional(),
});
export const criteriaList = z.array(criterionSchema).refine((l) => new Set(l.map((c) => c.id)).size === l.length, "criterion ids must be unique within a rubric");
export type CriterionInput = z.infer<typeof criterionSchema>;

/** What a mark at level `index` (0 = best) of `count` levels is worth: the frontend's levelShare, rounded. */
export const levelPoints = (maxPoints: number, index: number, count: number) =>
  count <= 1 ? maxPoints : Math.round((maxPoints * (count - 1 - index)) / (count - 1));

/** The level (0 = best) a mark falls on: the nearest by points, the better level on a tie; null when there are no levels. */
export function levelFor(points: number[], score: number): number | null {
  let best: number | null = null;
  let bestDiff = Infinity;
  points.forEach((p, i) => {
    const d = Math.abs(p - score);
    if (d < bestDiff) {
      best = i;
      bestDiff = d;
    }
  });
  return best;
}

/** `include` that loads a rubric's current version with everything under it. */
export const withCurrentVersion = {
  currentVersion: {
    include: {
      criteria: {
        orderBy: { position: "asc" },
        include: { levels: { orderBy: { position: "asc" } }, clos: { select: { cloId: true }, orderBy: { cloId: "asc" } } },
      },
    },
  },
} as const;

type CriterionRow = {
  criterionKey: string;
  name: string;
  description: string;
  maxPoints: number;
  weight: number;
  levels: { label: string; description: string }[];
  clos: { cloId: string }[];
};

export const toCriteria = (rows: CriterionRow[]): CriterionInput[] =>
  rows.map((c) => ({
    id: c.criterionKey,
    name: c.name,
    description: c.description,
    maxPoints: c.maxPoints,
    weight: c.weight,
    levels: c.levels.map((l) => ({ label: l.label, description: l.description })),
    ...(c.clos.length > 0 && { cloIds: c.clos.map((k) => k.cloId) }),
  }));

/** The comparable form of a criteria list: what makes two lists the same rubric (cloIds as a sorted set). */
const canonical = (list: CriterionInput[]) =>
  JSON.stringify(list.map((c) => [c.id, c.name, c.description, c.maxPoints, c.weight, c.levels.map((l) => [l.label, l.description]), [...new Set(c.cloIds ?? [])].sort()]));
export const sameCriteria = (a: CriterionInput[], b: CriterionInput[]) => canonical(a) === canonical(b);

// ── Writing criteria ─────────────────────────────────────────────────────────

/** 400 unless every cloId is a CLO of the course. */
async function assertClosOfCourse(tx: Tx, courseId: string, criteria: CriterionInput[]) {
  const ids = [...new Set(criteria.flatMap((c) => c.cloIds ?? []))];
  if (ids.length === 0) return;
  const found = await tx.clo.count({ where: { id: { in: ids }, courseId } });
  if (found !== ids.length) throw new HttpError(400, "cloIds must be CLOs of this course");
}

const rowData = (c: CriterionInput, position: number) => ({
  criterionKey: c.id,
  position,
  name: c.name,
  description: c.description,
  maxPoints: c.maxPoints,
  weight: c.weight,
  levels: { create: c.levels.map((l, i) => ({ position: i, label: l.label, description: l.description, points: levelPoints(c.maxPoints, i, c.levels.length) })) },
  clos: { create: [...new Set(c.cloIds ?? [])].map((cloId) => ({ cloId })) },
});

/** Adds the criteria of a version (a new one, or an empty one). */
export async function addCriteria(tx: Tx, versionId: string, courseId: string, criteria: CriterionInput[]) {
  await assertClosOfCourse(tx, courseId, criteria);
  for (const [position, c] of criteria.entries()) {
    await tx.rubricCriterion.create({ data: { rubricVersionId: versionId, ...rowData(c, position) } });
  }
}

/**
 * Makes the criteria of a version equal to `criteria`, in place: a criterion with the same key keeps its row (so marks and
 * calibration levels that point at it stay), the ones that are gone are deleted, new ones are added. Only for a version nothing has been
 * graded with — or for the seed.
 */
export async function syncCriteria(tx: Tx, versionId: string, courseId: string, criteria: CriterionInput[]) {
  await assertClosOfCourse(tx, courseId, criteria);
  const existing = await tx.rubricCriterion.findMany({ where: { rubricVersionId: versionId }, select: { id: true, criterionKey: true } });
  const keep = new Set(criteria.map((c) => c.id));
  const gone = existing.filter((e) => !keep.has(e.criterionKey)).map((e) => e.id);
  if (gone.length > 0) await tx.rubricCriterion.deleteMany({ where: { id: { in: gone } } });
  // positions are unique inside a version: park the survivors out of the way, then set the real ones
  const survivors = existing.filter((e) => keep.has(e.criterionKey));
  for (const [i, e] of survivors.entries()) await tx.rubricCriterion.update({ where: { id: e.id }, data: { position: 100000 + i } });
  const byKey = new Map(survivors.map((e) => [e.criterionKey, e.id]));
  for (const [position, c] of criteria.entries()) {
    const id = byKey.get(c.id);
    if (!id) {
      await tx.rubricCriterion.create({ data: { rubricVersionId: versionId, ...rowData(c, position) } });
      continue;
    }
    const { levels, clos, criterionKey: _k, position: _p, ...scalar } = rowData(c, position);
    await tx.rubricLevel.deleteMany({ where: { criterionId: id } });
    await tx.criterionClo.deleteMany({ where: { criterionId: id } });
    await tx.rubricCriterion.update({ where: { id }, data: { ...scalar, position, levels, clos } });
  }
}

/** Is any work graded with this version? (A mark, a note, or a status past "not graded".) Then it is never edited. */
export async function isLocked(tx: Tx, versionId: string): Promise<boolean> {
  const n = await tx.submission.count({
    where: { rubricVersionId: versionId, OR: [{ status: { not: "notGraded" } }, { criterionScores: { some: {} } }] },
  });
  return n > 0;
}

/** A new version of a rubric: version_no + 1 with the given criteria, made the current one. Returns its id. */
export async function newVersion(tx: Tx, rubricId: string, courseId: string, criteria: CriterionInput[], userId: string | null): Promise<string> {
  const last = await tx.rubricVersion.aggregate({ where: { rubricId }, _max: { versionNo: true } });
  const version = await tx.rubricVersion.create({ data: { rubricId, versionNo: (last._max.versionNo ?? 0) + 1, createdByUserId: userId } });
  await addCriteria(tx, version.id, courseId, criteria);
  await tx.rubric.update({ where: { id: rubricId }, data: { currentVersionId: version.id } });
  return version.id;
}

// ── What an assignment grades against ────────────────────────────────────────

export interface GradingCriterion {
  id: string;
  key: string;
  maxPoints: number;
  levelPoints: number[];
}
export interface GradingRubric {
  versionId: string;
  criteria: Map<string, GradingCriterion>;
}

/** The criteria an assignment is graded with: those of the current version of its oldest rubric. Null when it has none. */
export async function gradingRubricOf(tx: Tx, assignmentId: string): Promise<GradingRubric | null> {
  const rubric = await tx.rubric.findFirst({
    where: { assignmentId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      currentVersion: { select: { id: true, criteria: { select: { id: true, criterionKey: true, maxPoints: true, levels: { select: { points: true }, orderBy: { position: "asc" } } } } } },
    },
  });
  const v = rubric?.currentVersion;
  if (!v) return null;
  return {
    versionId: v.id,
    criteria: new Map(v.criteria.map((c) => [c.criterionKey, { id: c.id, key: c.criterionKey, maxPoints: c.maxPoints, levelPoints: c.levels.map((l) => l.points) }])),
  };
}

/** The picture of a rubric the audit log keeps. */
export const auditPicture = (criteria: CriterionInput[]) =>
  criteria.map((c) => ({ id: c.id, name: c.name, maxPoints: c.maxPoints, weight: c.weight, levels: c.levels.length, cloIds: c.cloIds ?? [] }));
