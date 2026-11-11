// Rubrics (HWAI-frontend/src/lib/assignments.ts Rubric): their criteria are rows of a version (src/lib/rubrics.ts), the API keeps the
// frontend's shape. Members read rubrics; making, editing and deleting one is a course setting (canEditSettings).
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { courseFilter, courseOfAssignment, courseOfRubric, requireMember, requireStaff, visibleCourses } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";
import { idOverride } from "../lib/content.js";
import {
  addCriteria,
  auditPicture,
  criteriaList,
  isLocked,
  newVersion,
  sameCriteria,
  syncCriteria,
  toCriteria,
  withCurrentVersion,
  type CriterionInput,
} from "../lib/rubrics.js";
import type { Prisma } from "../generated/prisma/client.js";

export const rubricsRouter = Router();

const rubricFields = z.object({
  name: z.string().trim().min(1),
  criteria: criteriaList,
  sourceRubricId: z.string().min(1).nullish(), // copied from ("Use a rubric from before"); must exist
});
export const rubricCreate = rubricFields.extend({ ...idOverride, assignmentId: z.string().optional() });
export const rubricUpdate = rubricFields.partial();

type RubricRow = Prisma.RubricGetPayload<{ include: typeof withCurrentVersion }>;

/** A rubric as the API gives it: its current version's criteria (`version` says which version that is). */
export function toRubric(r: RubricRow) {
  return {
    id: r.id,
    assignmentId: r.assignmentId,
    name: r.name,
    criteria: r.currentVersion ? toCriteria(r.currentVersion.criteria) : [],
    ...(r.currentVersion && { version: r.currentVersion.versionNo, versionNo: r.currentVersion.versionNo, currentVersionId: r.currentVersion.id }),
    ...(r.sourceRubricId !== null && { sourceRubricId: r.sourceRubricId }),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

rubricsRouter.get("/rubrics", async (req, res) => {
  const courseId = courseFilter(await visibleCourses(principalOf(req)));
  const rows = await prisma.rubric.findMany({
    where: courseId && { assignment: { courseId } },
    include: withCurrentVersion,
    orderBy: { createdAt: "asc" },
  });
  res.json(rows.map(toRubric));
});

rubricsRouter.get("/assignments/:id/rubrics", async (req, res) => {
  await requireMember(req, await courseOfAssignment(req.params.id));
  const rows = await prisma.rubric.findMany({ where: { assignmentId: req.params.id }, include: withCurrentVersion, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toRubric));
});

rubricsRouter.post("/assignments/:id/rubrics", async (req, res) => {
  const courseId = await courseOfAssignment(req.params.id);
  await requireStaff(req, courseId, "canEditSettings");
  const { assignmentId: _ignored, criteria, ...data } = parse(rubricCreate, req.body);
  const row = await prisma.$transaction(async (tx) => {
    const rubric = await tx.rubric.create({ data: { ...data, assignmentId: req.params.id } });
    const version = await tx.rubricVersion.create({ data: { rubricId: rubric.id, versionNo: 1, createdByUserId: principalOf(req).userId } });
    await addCriteria(tx, version.id, courseId, criteria);
    await tx.rubric.update({ where: { id: rubric.id }, data: { currentVersionId: version.id } });
    await writeAudit(tx, req, {
      action: "rubric.create", entityType: "rubric", entityId: rubric.id, courseId,
      after: { name: rubric.name, assignmentId: req.params.id, version: 1, criteria: auditPicture(criteria) },
    });
    return tx.rubric.findUniqueOrThrow({ where: { id: rubric.id }, include: withCurrentVersion });
  });
  res.status(201).json(toRubric(row));
});

// Changing the name or sourceRubricId just changes it. Changing the criteria: when nothing has been graded with the current version it
// is edited in place; when work has been graded with it, it stays as it was and a new version is made (the audit log records either).
rubricsRouter.patch("/rubrics/:id", async (req, res) => {
  const { criteria, ...data } = parse(rubricUpdate, req.body);
  const courseId = await courseOfRubric(req.params.id);
  await requireStaff(req, courseId, "canEditSettings");
  const row = await prisma.$transaction(async (tx) => {
    const before = await tx.rubric.findUniqueOrThrow({ where: { id: req.params.id }, include: withCurrentVersion });
    if (Object.keys(data).length > 0) await tx.rubric.update({ where: { id: req.params.id }, data });
    if (criteria) {
      const current: CriterionInput[] = before.currentVersion ? toCriteria(before.currentVersion.criteria) : [];
      if (!before.currentVersion || !sameCriteria(current, criteria)) {
        const entity = { entityType: "rubric", entityId: req.params.id, courseId };
        if (!before.currentVersion) {
          await newVersion(tx, req.params.id, courseId, criteria, principalOf(req).userId);
          await writeAudit(tx, req, { ...entity, action: "rubric.new_version", before: { criteria: [] }, after: { version: 1, criteria: auditPicture(criteria) } });
        } else if (await isLocked(tx, before.currentVersion.id)) {
          await newVersion(tx, req.params.id, courseId, criteria, principalOf(req).userId);
          await writeAudit(tx, req, {
            ...entity, action: "rubric.new_version",
            before: { version: before.currentVersion.versionNo, criteria: auditPicture(current) },
            after: { version: before.currentVersion.versionNo + 1, criteria: auditPicture(criteria) },
          });
        } else {
          await syncCriteria(tx, before.currentVersion.id, courseId, criteria);
          await tx.rubric.update({ where: { id: req.params.id }, data: { updatedAt: new Date() } });
          await writeAudit(tx, req, {
            ...entity, action: "rubric.edit_criteria",
            before: { version: before.currentVersion.versionNo, criteria: auditPicture(current) },
            after: { version: before.currentVersion.versionNo, criteria: auditPicture(criteria) },
          });
        }
      }
    }
    return tx.rubric.findUniqueOrThrow({ where: { id: req.params.id }, include: withCurrentVersion });
  });
  res.json(toRubric(row));
});

// Every version of a rubric with its criteria (oldest first), for showing which criteria a submission was graded against (its rubricVersionId).
rubricsRouter.get("/rubrics/:id/versions", async (req, res) => {
  await requireStaff(req, await courseOfRubric(req.params.id));
  const rubric = await prisma.rubric.findUniqueOrThrow({
    where: { id: req.params.id },
    select: {
      currentVersionId: true,
      versions: {
        orderBy: { versionNo: "asc" },
        include: { ...withCurrentVersion.currentVersion.include, createdBy: { select: { id: true, name: true } } },
      },
    },
  });
  res.json(
    rubric.versions.map((v) => ({
      id: v.id,
      versionNo: v.versionNo,
      current: v.id === rubric.currentVersionId,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.createdBy,
      criteria: toCriteria(v.criteria),
    })),
  );
});

// A rubric that graded work was done with stays: deleting it would take the criteria those marks were given against with it.
rubricsRouter.delete("/rubrics/:id", async (req, res) => {
  const courseId = await courseOfRubric(req.params.id);
  await requireStaff(req, courseId, "canEditSettings");
  await prisma.$transaction(async (tx) => {
    const rubric = await tx.rubric.findUniqueOrThrow({ where: { id: req.params.id }, include: { versions: { select: { id: true } } } });
    for (const v of rubric.versions) {
      if (await isLocked(tx, v.id)) throw new HttpError(409, "Work has been graded with this rubric, so it cannot be deleted");
    }
    await tx.rubric.delete({ where: { id: req.params.id } });
    await writeAudit(tx, req, { action: "rubric.delete", entityType: "rubric", entityId: req.params.id, courseId, before: { name: rubric.name, versions: rubric.versions.length } });
  });
  res.status(204).end();
});
