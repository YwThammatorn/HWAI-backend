import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { requireAdmin, requireStaff } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";
import { deleteUnreferencedFiles, filesHeldByAssignments } from "../lib/file-gc.js";
import { deleteObjectsQuietly } from "../lib/storage.js";
import { courseInclude, teacherInclude, termFromApi, toCourse, toManagedTeacher } from "../lib/serialize.js";

export const coursesRouter = Router();

const courseFields = z.object({
  name: z.string().trim().min(1),
  description: z.string(),
  status: z.enum(["active", "archived"]),
  coverColor: z.string().min(1),
  icon: z.enum(["book", "chart", "flask", "code", "palette", "laptop", "graduation", "globe"]), // COURSE_ICON_KEYS in HWAI-frontend
  code: z.string().nullish(), // accepted and ignored: the code is the course template's (frontend mock mode still sends it)
  courseTemplateId: z.string().nullish(),
  academicYear: z.number().int().nullish(),
  term: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullish(), // no summer term
  sectionNumber: z.string().nullish(),
  schedule: z.string().nullish(),
  room: z.string().nullish(),
});

export const courseCreate = courseFields.extend({
  id: z.string().min(1).optional(),
  description: courseFields.shape.description.default(""),
  status: courseFields.shape.status.default("active"),
  icon: courseFields.shape.icon.default("book"),
});
export const courseUpdate = courseFields.partial();

// What a course's own staff may change (with canEditSettings) — the teacher's course and settings
// pages. Which subject / year / term / section a course is stays with admins.
const STAFF_FIELDS = new Set(["name", "description", "status", "coverColor", "icon", "schedule", "room"]);

function mapTerm<T extends { term?: 1 | 2 | 3 | null; code?: string | null }>(data: T) {
  const { term, code: _fromTemplate, ...rest } = data;
  if (term === undefined) return rest;
  return { ...rest, term: term === null ? null : termFromApi(term) };
}

coursesRouter.get("/courses", async (_req, res) => {
  const rows = await prisma.course.findMany({ include: courseInclude, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toCourse));
});

coursesRouter.get("/courses/:id", async (req, res) => {
  const row = await prisma.course.findUniqueOrThrow({ where: { id: req.params.id }, include: courseInclude });
  res.json(toCourse(row));
});

coursesRouter.post("/courses", async (req, res) => {
  requireAdmin(req);
  const data = parse(courseCreate, req.body);
  const row = await prisma.course.create({ data: mapTerm(data), include: courseInclude });
  res.status(201).json(toCourse(row));
});

coursesRouter.patch("/courses/:id", async (req, res) => {
  const data = parse(courseUpdate, req.body);
  if (!principalOf(req).admin) {
    await requireStaff(req, req.params.id, "canEditSettings");
    const adminOnly = Object.keys(data).filter((k) => !STAFF_FIELDS.has(k) && k !== "code"); // code: ignored
    if (adminOnly.length > 0) throw new HttpError(403, `Only an admin can change: ${adminOnly.join(", ")}`);
  }
  const row = await prisma.course.update({ where: { id: req.params.id }, data: mapTerm(data), include: courseInclude });
  res.json(toCourse(row));
});

// Teacher assignments (teacher_courses) cascade-delete via the FK.
coursesRouter.delete("/courses/:id", async (req, res) => {
  requireAdmin(req);
  // The files held by the course's assignments and their submissions go with it (unless something else still holds them).
  const storageKeys = await prisma.$transaction(async (tx) => {
    const gone = await tx.course.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { name: true, _count: { select: { assignments: true, enrollments: true } } },
    });
    const held = await filesHeldByAssignments(tx, { courseId: req.params.id });
    await tx.course.delete({ where: { id: req.params.id } });
    const keys = await deleteUnreferencedFiles(tx, held);
    await writeAudit(tx, req, {
      action: "course.delete", entityType: "course", entityId: req.params.id, courseId: req.params.id,
      before: { name: gone.name, assignments: gone._count.assignments, students: gone._count.enrollments, filesDeleted: keys.length },
    });
    return keys;
  });
  await deleteObjectsQuietly(storageKeys);
  res.status(204).end();
});

coursesRouter.get("/courses/:id/teachers", async (req, res) => {
  const rows = await prisma.teacher.findMany({
    where: { user: { sectionRoles: { some: { courseId: req.params.id, role: "teacher" } } } },
    include: teacherInclude,
    orderBy: { user: { createdAt: "asc" } },
  });
  res.json(rows.map(toManagedTeacher));
});
