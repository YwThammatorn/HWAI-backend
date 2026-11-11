import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { isStaffAnywhere, requireAdmin } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";
import { removeKind, splitUserFields, userFor } from "../lib/accounts.js";
import { toCohortStudent } from "../lib/serialize.js";
import { writeAudit } from "../lib/audit.js";
import { deleteObjectsQuietly } from "../lib/storage.js";

// A CohortStudent is a user (title, name, email, status) who is a student (studentId, program, curriculum);
// its id is the user id.
const include = { user: true } as const;

export const cohortStudentsRouter = Router();

const studentFields = z.object({
  studentId: z.string().trim().min(1),
  title: z.string().trim().nullish(),
  name: z.string().trim().min(1), // full name
  email: z.string().trim().toLowerCase().pipe(z.email()),
  // CE / CECS / CEI — spacing and case are forgiven (CSV imports), anything else is a 400
  program: z.preprocess((v) => (typeof v === "string" ? v.trim().toUpperCase() : v), z.enum(["CE", "CECS", "CEI"])),
  status: z.enum(["active", "inactive"]).optional(),
});
export const studentCreate = studentFields.extend({ id: z.string().min(1).optional() });
export const studentUpdate = studentFields.partial();
// Same change for many students (e.g. deactivating a whole batch). studentId is unique per student,
// so it can't be set in bulk.
export const studentBulkUpdate = z.object({
  ids: z.array(z.string().min(1)).min(1),
  data: studentUpdate.omit({ studentId: true }),
});

// Staff (and admins) see the whole cohort — they enrol students and pick TAs from it. A student
// sees only their own record.
cohortStudentsRouter.get("/cohort-students", async (req, res) => {
  const p = principalOf(req);
  const everyone = await isStaffAnywhere(p);
  const rows = await prisma.student.findMany({
    where: everyone ? undefined : { userId: p.student?.id ?? "" },
    include,
    orderBy: { studentId: "asc" },
  });
  res.json(rows.map(toCohortStudent));
});

// Takes an array (single add and CSV import share this endpoint). All-or-nothing: one duplicate
// studentId (or a student / teacher already using the email) rejects the whole batch with 409. An email that
// is already a user (e.g. an admin) makes that user a student.
cohortStudentsRouter.post("/cohort-students", async (req, res) => {
  requireAdmin(req);
  const items = parse(z.array(studentCreate), req.body);
  const rows = await prisma.$transaction(async (tx) => {
    const out = [];
    for (const data of items) {
      const userId = await userFor(tx, "student", data);
      out.push(
        await tx.student.create({
          data: { userId, studentId: data.studentId, program: data.program },
          include,
        }),
      );
    }
    await writeAudit(tx, req, {
      action: items.length > 1 ? "student.import" : "student.create",
      entityType: "student",
      entityId: items.length === 1 ? out[0]?.userId : null,
      after: { count: out.length, studentIds: items.map((i) => i.studentId) },
    });
    return out;
  });
  res.status(201).json(rows.map(toCohortStudent));
});

// All-or-nothing: if any id doesn't exist, nothing is changed and the response is 404.
cohortStudentsRouter.patch("/cohort-students", async (req, res) => {
  requireAdmin(req);
  const { ids, data } = parse(studentBulkUpdate, req.body);
  const unique = [...new Set(ids)];
  const { user, rest } = splitUserFields(data);
  const rows = await prisma.$transaction(async (tx) => {
    const count = await tx.student.count({ where: { userId: { in: unique } } });
    if (count !== unique.length) throw new HttpError(404, `${unique.length - count} student(s) not found`);
    if (Object.keys(user).length > 0) await tx.user.updateMany({ where: { id: { in: unique } }, data: user });
    if (Object.keys(rest).length > 0) await tx.student.updateMany({ where: { userId: { in: unique } }, data: rest });
    return tx.student.findMany({ where: { userId: { in: unique } }, include, orderBy: { studentId: "asc" } });
  });
  res.json(rows.map(toCohortStudent));
});

cohortStudentsRouter.patch("/cohort-students/:id", async (req, res) => {
  requireAdmin(req);
  // title / name / email / status are the user's; studentId, program and curriculum the student's.
  const { user, rest } = splitUserFields(parse(studentUpdate, req.body));
  const row = await prisma.$transaction(async (tx) => {
    await tx.student.findUniqueOrThrow({ where: { userId: req.params.id }, select: { userId: true } });
    if (Object.keys(user).length > 0) await tx.user.update({ where: { id: req.params.id }, data: user });
    return tx.student.update({ where: { userId: req.params.id }, data: rest, include });
  });
  res.json(toCohortStudent(row));
});

// Deleting a student is for good (admins deactivate to keep someone's work): the database removes them from
// every roster and team and deletes their submissions (FK cascades on students.student_id), their TA roles go,
// and their uploaded files too — except a file a teammate's submission still points at (a team hands in the
// same files). The user goes as well unless they are something else (an admin). One transaction; once it has
// committed the files' objects are deleted from storage too (best effort — files:cleanup finds any that stay).
cohortStudentsRouter.delete("/cohort-students/:id", async (req, res) => {
  requireAdmin(req);
  const storageKeys = await prisma.$transaction(async (tx) => {
    const student = await tx.student.findUniqueOrThrow({
      where: { userId: req.params.id },
      select: { studentId: true, program: true, user: { select: { email: true, name: true } }, _count: { select: { submissions: true, enrollments: true } } },
    });
    // The files their submissions hold (attachments and the snapshot's document) — checked again once the submissions are gone.
    const held = await Promise.all([
      tx.submissionAttachment.findMany({ where: { fileId: { not: null }, submission: { studentId: student.studentId } }, select: { fileId: true } }),
      tx.submissionSnapshot.findMany({ where: { submission: { studentId: student.studentId } }, select: { documentFileId: true } }),
    ]);
    const candidates = [...new Set([...held[0].map((r) => r.fileId), ...held[1].map((r) => r.documentFileId)].flatMap((id) => (id ? [id] : [])))];
    await removeKind(tx, "student", req.params.id);
    await writeAudit(tx, req, {
      action: "student.delete", entityType: "student", entityId: req.params.id,
      before: { studentId: student.studentId, email: student.user.email, name: student.user.name, program: student.program, submissions: student._count.submissions, courses: student._count.enrollments },
    });
    if (candidates.length === 0) return [];
    // A team hands in the same files: a file a teammate's submission (or anything else) still points at stays.
    const gone = await tx.storedFile.findMany({
      where: { id: { in: candidates }, submissionAttachments: { none: {} }, assignmentAttachments: { none: {} }, snapshotDocuments: { none: {} } },
      select: { id: true, storageKey: true },
    });
    await tx.storedFile.deleteMany({ where: { id: { in: gone.map((f) => f.id) } } });
    return gone.map((f) => f.storageKey);
  });
  await deleteObjectsQuietly(storageKeys);
  res.status(204).end();
});
