// Which assignments a TA grades in a course (HWAI-frontend/src/lib/grading-assignments.ts, scope "assignments" — the only
// scope written now; the older ones belong to a page that was archived). One record per (course, TA).
//
// A course with no record for a TA leaves them free to grade anything in it; with a record, a TA grades only the listed
// assignments (checked where grades are written: src/lib/access.ts requireMayGrade). Teachers and co-teachers
// (canEditSettings) make, change and remove the records; a TA reads their own.
import { Router, type Request } from "express";
import { z } from "zod";
import type { GradingAssignment } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { requireStaff, visibleCourses } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";

export const gradingAssignmentsRouter = Router();

const assignmentIds = z.array(z.string().min(1)).transform((ids) => [...new Set(ids)]);
const scope = z.object({ type: z.literal("assignments"), assignmentIds });

export const gradingAssignmentCreate = z.object({
  id: z.string().min(1).optional(),
  courseId: z.string().optional(), // the path's courseId wins
  /** The TA's user id (the frontend's CohortStudent.id of a student who holds the TA role). */
  taAccountId: z.string().min(1),
  scope,
});
// What the frontend's updateGradingAssignment() may change.
export const gradingAssignmentUpdate = z.object({ taAccountId: z.string().min(1), scope }).partial();

const withItems = { assignments: { select: { assignmentId: true } } } as const;
type Row = GradingAssignment & { assignments: { assignmentId: string }[] };

function toGradingAssignment(r: Row) {
  return {
    id: r.id,
    courseId: r.courseId,
    taAccountId: r.taUserId,
    scope: { type: "assignments" as const, assignmentIds: r.assignments.map((i) => i.assignmentId).sort() },
  };
}

/** The user must hold the TA role in the course, and every assignment must be the course's. */
async function check(courseId: string, taUserId: string | undefined, ids: string[] | undefined) {
  if (taUserId !== undefined) {
    const role = await prisma.sectionRole.findUnique({ where: { courseId_userId: { courseId, userId: taUserId } }, select: { role: true } });
    if (role?.role !== "ta") throw new HttpError(400, "taAccountId must be a TA of this course");
  }
  if (ids && ids.length > 0) {
    const found = await prisma.assignment.count({ where: { courseId, id: { in: ids } } });
    if (found !== ids.length) throw new HttpError(400, "Every assignment must belong to this course");
  }
}

/** Records the caller may see: all as admin; as staff of a course, the whole course if they can edit its settings, else their own. */
async function listFor(req: Request, courseId?: string) {
  const p = principalOf(req);
  const v = await visibleCourses(p);
  const rows = await prisma.gradingAssignment.findMany({
    where: courseId ? { courseId } : {},
    include: withItems,
    orderBy: { createdAt: "asc" },
  });
  if (v === "all") return rows.map(toGradingAssignment);
  return rows
    .filter((r) => {
      const perms = v.staff.get(r.courseId);
      return perms && (perms.canEditSettings || r.taUserId === p.userId);
    })
    .map(toGradingAssignment);
}

gradingAssignmentsRouter.get("/grading-assignments", async (req, res) => {
  res.json(await listFor(req));
});

gradingAssignmentsRouter.get("/courses/:courseId/grading-assignments", async (req, res) => {
  await requireStaff(req, req.params.courseId);
  res.json(await listFor(req, req.params.courseId));
});

// One record per TA per course (409 on a second — change the first).
gradingAssignmentsRouter.post("/courses/:courseId/grading-assignments", async (req, res) => {
  const courseId = req.params.courseId;
  await requireStaff(req, courseId, "canEditSettings");
  const { id, taAccountId, scope: sc } = parse(gradingAssignmentCreate, req.body);
  await check(courseId, taAccountId, sc.assignmentIds);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.gradingAssignment.create({
      data: {
        ...(id && { id }),
        courseId,
        taUserId: taAccountId,
        assignments: { create: sc.assignmentIds.map((assignmentId) => ({ assignmentId })) },
      },
      include: withItems,
    });
    await writeAudit(tx, req, { action: "grading_assignment.create", entityType: "grading_assignment", entityId: created.id, courseId, after: summary(created) });
    return created;
  });
  res.status(201).json(toGradingAssignment(row));
});

/** What the audit log keeps of a record: the TA and the assignments. */
const summary = (r: Row) => ({ taUserId: r.taUserId, assignmentIds: r.assignments.map((i) => i.assignmentId).sort() });

async function findRow(id: string) {
  const row = await prisma.gradingAssignment.findUnique({ where: { id }, include: withItems });
  if (!row) throw new HttpError(404, "Grading assignment not found");
  return row;
}

gradingAssignmentsRouter.patch("/grading-assignments/:id", async (req, res) => {
  const current = await findRow(req.params.id);
  await requireStaff(req, current.courseId, "canEditSettings");
  const { taAccountId, scope: sc } = parse(gradingAssignmentUpdate, req.body);
  await check(current.courseId, taAccountId, sc?.assignmentIds);
  const row = await prisma.$transaction(async (tx) => {
    if (sc) await tx.gradingAssignmentItem.deleteMany({ where: { gradingAssignmentId: current.id } });
    const updated = await tx.gradingAssignment.update({
      where: { id: current.id },
      data: {
        ...(taAccountId && { taUserId: taAccountId }),
        ...(sc && { assignments: { create: sc.assignmentIds.map((assignmentId) => ({ assignmentId })) } }),
      },
      include: withItems,
    });
    await writeAudit(tx, req, { action: "grading_assignment.update", entityType: "grading_assignment", entityId: current.id, courseId: current.courseId, before: summary(current), after: summary(updated) });
    return updated;
  });
  res.json(toGradingAssignment(row));
});

gradingAssignmentsRouter.delete("/grading-assignments/:id", async (req, res) => {
  const current = await findRow(req.params.id);
  await requireStaff(req, current.courseId, "canEditSettings");
  await prisma.$transaction(async (tx) => {
    await tx.gradingAssignment.delete({ where: { id: current.id } });
    await writeAudit(tx, req, { action: "grading_assignment.delete", entityType: "grading_assignment", entityId: current.id, courseId: current.courseId, before: summary(current) });
  });
  res.status(204).end();
});

const taQuery = (req: Request) => {
  const ta = req.query.taAccountId;
  if (typeof ta !== "string" || ta === "") throw new HttpError(400, "taAccountId is required");
  return ta;
};

// Take back a TA's work in one course (the TA stays appointed) …
gradingAssignmentsRouter.delete("/courses/:courseId/grading-assignments", async (req, res) => {
  await requireStaff(req, req.params.courseId, "canEditSettings");
  const taUserId = taQuery(req);
  await prisma.$transaction(async (tx) => {
    const gone = await tx.gradingAssignment.findMany({ where: { courseId: req.params.courseId, taUserId }, include: withItems });
    await tx.gradingAssignment.deleteMany({ where: { courseId: req.params.courseId, taUserId } });
    for (const g of gone) await writeAudit(tx, req, { action: "grading_assignment.delete", entityType: "grading_assignment", entityId: g.id, courseId: g.courseId, before: summary(g) });
  });
  res.status(204).end();
});

// … or in every course the caller can edit the settings of.
gradingAssignmentsRouter.delete("/grading-assignments", async (req, res) => {
  const taUserId = taQuery(req);
  const p = principalOf(req);
  const v = await visibleCourses(p);
  const courseIds = v === "all" ? undefined : [...v.staff].filter(([, perms]) => perms.canEditSettings).map(([id]) => id);
  await prisma.$transaction(async (tx) => {
    const where = { taUserId, ...(courseIds && { courseId: { in: courseIds } }) };
    const gone = await tx.gradingAssignment.findMany({ where, include: withItems });
    await tx.gradingAssignment.deleteMany({ where });
    for (const g of gone) await writeAudit(tx, req, { action: "grading_assignment.delete", entityType: "grading_assignment", entityId: g.id, courseId: g.courseId, before: summary(g) });
  });
  res.status(204).end();
});
