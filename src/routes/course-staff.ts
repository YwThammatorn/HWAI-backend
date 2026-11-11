// Course staff and outcomes: section roles ("Collaborators") and CLOs
// (HWAI-frontend/src/lib/section-roles.ts, src/lib/clo.ts).
import { Router } from "express";
import { z } from "zod";
import type { Clo, SectionRole } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { courseFilter, requireMember, requireStaff, visibleCourses } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";

export const courseStaffRouter = Router();

const iso = (d: Date) => d.toISOString();

// ── Section roles ────────────────────────────────────────────────────────────

const ROLE_TO_DB = { teacher: "teacher", ta: "ta", "co-teacher": "coTeacher" } as const;
const ROLE_TO_API = { teacher: "teacher", ta: "ta", coTeacher: "co-teacher" } as const;
type ApiRole = keyof typeof ROLE_TO_DB;

export const sectionRoleCreate = z.object({
  id: z.string().min(1).optional(),
  courseId: z.string().optional(), // the path's courseId wins
  /** A user id: a student's (TA) or a teacher's (co-teacher) — the frontend's CohortStudent.id / ManagedTeacher.id. */
  accountId: z.string().min(1),
  role: z.enum(["teacher", "ta", "co-teacher"]),
  // (permissions from older clients are dropped: what a role may do comes from the role)
});

/** `accountId` on the way out: the user id. */
function toSectionRole(r: SectionRole) {
  return {
    id: r.id,
    accountId: r.userId,
    courseId: r.courseId,
    role: ROLE_TO_API[r.role],
  };
}

/** Whether the user `accountId` can hold `role` (the database doesn't check it): a TA is a student, a co-teacher a teacher. */
async function resolveAccount(accountId: string, role: ApiRole) {
  const user = await prisma.user.findUnique({ where: { id: accountId }, select: { teacher: { select: { userId: true } }, student: { select: { userId: true } } } });
  if (!user) throw new HttpError(400, "accountId is neither a teacher nor a student");
  if (role === "ta") {
    if (!user.student) throw new HttpError(400, "A TA must be a student");
  } else if (!user.teacher) {
    throw new HttpError(400, user.student ? "A student can only be a TA" : "Only a teacher account can be a co-teacher");
  }
  return { userId: accountId };
}

/** A course's own teacher (role "teacher") is an admin's assignment — /managed-teachers, not this API. */
const ASSIGNED_BY_ADMIN = "A course's teacher is assigned by an admin (managed teachers), not as a section role";
const onlyCollaborators = { role: { not: "teacher" as const } };

async function findRole(id: string) {
  const row = await prisma.sectionRole.findUnique({ where: { id } });
  if (!row) throw new HttpError(404, "Section role not found");
  return row;
}

// This API is about collaborators — TAs and co-teachers; a course's teacher rows are left out (the frontend
// shows them from ManagedTeacher.courseIds). Reading needs membership in the course; adding and removing
// roles needs canManageRoster — only the teacher and co-teachers have it (TAs don't), so nobody can hand out
// more than they hold.
courseStaffRouter.get("/section-roles", async (req, res) => {
  const courseId = courseFilter(await visibleCourses(principalOf(req)));
  const rows = await prisma.sectionRole.findMany({ where: { ...(courseId && { courseId }), ...onlyCollaborators }, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toSectionRole));
});

courseStaffRouter.get("/courses/:courseId/roles", async (req, res) => {
  await requireMember(req, req.params.courseId);
  const rows = await prisma.sectionRole.findMany({ where: { courseId: req.params.courseId, ...onlyCollaborators }, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toSectionRole));
});

// One role per person per course (409 on a second).
courseStaffRouter.post("/courses/:courseId/roles", async (req, res) => {
  await requireStaff(req, req.params.courseId, "canManageRoster");
  const { id, accountId, role } = parse(sectionRoleCreate, req.body);
  if (role === "teacher") throw new HttpError(400, ASSIGNED_BY_ADMIN);
  const account = await resolveAccount(accountId, role);
  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.sectionRole.create({
      data: { ...(id && { id }), courseId: req.params.courseId, role: ROLE_TO_DB[role], ...account },
    });
    await writeAudit(tx, req, {
      action: "section_role.add", entityType: "section_role", entityId: created.id, courseId: created.courseId,
      after: { userId: created.userId, role: created.role },
    });
    return created;
  });
  res.status(201).json(toSectionRole(row));
});

courseStaffRouter.delete("/section-roles/:id", async (req, res) => {
  const current = await findRole(req.params.id);
  if (current.role === "teacher") throw new HttpError(400, ASSIGNED_BY_ADMIN);
  await requireStaff(req, current.courseId, "canManageRoster");
  // a TA's grading assignments in the course go with the role
  await prisma.$transaction(async (tx) => {
    if (current.role === "ta") {
      const gone = await tx.gradingAssignment.findMany({
        where: { courseId: current.courseId, taUserId: current.userId },
        include: { assignments: { select: { assignmentId: true } } },
      });
      await tx.gradingAssignment.deleteMany({ where: { courseId: current.courseId, taUserId: current.userId } });
      for (const g of gone) {
        await writeAudit(tx, req, {
          action: "grading_assignment.delete", entityType: "grading_assignment", entityId: g.id, courseId: g.courseId,
          before: { taUserId: g.taUserId, assignmentIds: g.assignments.map((i) => i.assignmentId).sort(), because: "TA role removed" },
        });
      }
    }
    await tx.sectionRole.delete({ where: { id: req.params.id } });
    await writeAudit(tx, req, {
      action: "section_role.remove", entityType: "section_role", entityId: current.id, courseId: current.courseId,
      before: { userId: current.userId, role: current.role },
    });
  });
  res.status(204).end();
});

// ── CLOs ─────────────────────────────────────────────────────────────────────

const cloFields = z.object({
  code: z.string().trim().min(1),
  text: z.string().trim().min(1),
  /** A student passes this CLO when their marks on the criteria linked to it reach this share (0..1) of the points; default 0.6. */
  passThreshold: z.number().min(0).max(1).optional(),
});
export const cloCreate = cloFields.extend({ id: z.string().min(1).optional(), courseId: z.string().optional() });
export const cloUpdate = cloFields.partial();

function toClo(c: Clo) {
  return { id: c.id, courseId: c.courseId, code: c.code, text: c.text, passThreshold: c.passThreshold, createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt) };
}

async function courseOfClo(id: string) {
  const c = await prisma.clo.findUnique({ where: { id }, select: { courseId: true } });
  if (!c) throw new HttpError(404, "CLO not found");
  return c.courseId;
}

// CLOs are course settings: reading needs membership, changing them canEditSettings.
courseStaffRouter.get("/clos", async (req, res) => {
  const courseId = courseFilter(await visibleCourses(principalOf(req)));
  const rows = await prisma.clo.findMany({ where: courseId && { courseId }, orderBy: [{ courseId: "asc" }, { createdAt: "asc" }] });
  res.json(rows.map(toClo));
});

courseStaffRouter.get("/courses/:courseId/clos", async (req, res) => {
  await requireMember(req, req.params.courseId);
  const rows = await prisma.clo.findMany({ where: { courseId: req.params.courseId }, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toClo));
});

courseStaffRouter.post("/courses/:courseId/clos", async (req, res) => {
  await requireStaff(req, req.params.courseId, "canEditSettings");
  const { courseId: _ignored, ...data } = parse(cloCreate, req.body);
  const row = await prisma.clo.create({ data: { ...data, courseId: req.params.courseId } });
  res.status(201).json(toClo(row));
});

courseStaffRouter.patch("/clos/:id", async (req, res) => {
  await requireStaff(req, await courseOfClo(req.params.id), "canEditSettings");
  const data = parse(cloUpdate, req.body);
  const row = await prisma.clo.update({ where: { id: req.params.id }, data });
  res.json(toClo(row));
});

courseStaffRouter.delete("/clos/:id", async (req, res) => {
  await requireStaff(req, await courseOfClo(req.params.id), "canEditSettings");
  await prisma.clo.delete({ where: { id: req.params.id } });
  res.status(204).end();
});
