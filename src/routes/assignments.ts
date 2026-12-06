// Assignments, their rubrics and submissions (HWAI-frontend/src/lib/assignments.ts).
import { Router } from "express";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import {
  courseFilter,
  courseOfAssignment,
  requireMayGrade,
  requireMember,
  requireStaff,
  visibleCourses,
} from "../lib/access.js";
import { principalOf, type Principal } from "../lib/auth.js";
import { writeAudit } from "../lib/audit.js";
import { deleteUnreferencedFiles, filesHeldByAssignments } from "../lib/file-gc.js";
import { deleteObjectsQuietly } from "../lib/storage.js";
import { aiEvidenceSchema, applyCriterionData, criterionNotes, criterionPoints, logTotalChange, resetScores, withScores, type CriterionData } from "../lib/scores.js";
import {
  attachmentList,
  attachmentRows,
  snapshotCreate,
  snapshotDocumentId,
  snapshotSchema,
  withAttachments,
  withSnapshot,
  type AttachmentInput,
  idOverride,
  isoDate,
  isoMoment,
  endOfThaiDay,
  closeAtOf,
  submissionStatus,
  toAssignment,
  toSubmission,
  cleanLatePolicy,
  latePolicyProblem,
  latePolicySchema,
  type LatePolicy,
  withMembers,
  withRubricIds,
  withDue,
  withStudent,
} from "../lib/content.js";

export const assignmentsRouter = Router();

/** An optional JSON column: `null` must be written as Prisma.DbNull, `undefined` leaves it alone. */
const json = <T>(v: T | null | undefined) =>
  v === undefined ? undefined : v === null ? Prisma.DbNull : (v as Prisma.InputJsonValue);

// ── Assignments ──────────────────────────────────────────────────────────────

const assignmentFields = z.object({
  name: z.string().trim().min(1),
  description: z.string(),
  attachments: attachmentList.nullish(),
  dueAt: isoMoment.nullish(), // the deadline, to the minute; exams have none; wins over dueDate
  dueDate: isoDate.nullish(), // the same as a day (its end, Thai time) — kept for older clients
  maxPoints: z.number().positive(),
  categoryId: z.string().min(1).nullish(),
  acceptsFiles: z.boolean(),
  fileTypes: z.array(z.enum(["figma", "pdf", "image"])),
  submissionType: z.enum(["individual", "group"]),
  maxGroupSize: z.number().int().min(2).max(20).nullable(),
  // Accepted and ignored: the API derives rubricIds from the assignment's rubrics (oldest first).
  rubricIds: z.array(z.string().min(1)),
  gradingFinalized: z.boolean().optional(),
  isExam: z.boolean().optional(),
  gradingMode: z.enum(["ai", "manual"]).nullish(), // teacher's choice; null = not chosen yet
  latePolicy: latePolicySchema.nullish(), // null = none (closes at the deadline)
  rubricRestartedAt: z.iso.datetime({ offset: true }).nullish(), // set / cleared by the frontend around an AI re-grade
});
export const assignmentCreate = assignmentFields.extend({
  ...idOverride,
  courseId: z.string().optional(), // the path's courseId wins
  description: assignmentFields.shape.description.default(""),
  acceptsFiles: assignmentFields.shape.acceptsFiles.default(true),
  fileTypes: assignmentFields.shape.fileTypes.default([]),
  submissionType: assignmentFields.shape.submissionType.default("individual"),
  maxGroupSize: assignmentFields.shape.maxGroupSize.default(null),
  rubricIds: assignmentFields.shape.rubricIds.optional(),
});
export const assignmentUpdate = assignmentFields.partial();

/** The deadline a request sets: dueAt, else the end of dueDate (Thai time); null clears it; undefined leaves it alone. */
function dueFrom(data: { dueAt?: string | null; dueDate?: string | null }): Date | null | undefined {
  if (data.dueAt !== undefined) return data.dueAt === null ? null : new Date(data.dueAt);
  if (data.dueDate !== undefined) return data.dueDate === null ? null : endOfThaiDay(data.dueDate);
  return undefined;
}

function assignmentData<T extends {
  attachments?: unknown; dueAt?: string | null; dueDate?: string | null; rubricIds?: string[]; latePolicy?: LatePolicy | null; rubricRestartedAt?: string | null;
}>(data: T) {
  const { attachments: _attachments, dueAt: _at, dueDate: _date, rubricIds: _derived, latePolicy, rubricRestartedAt, ...rest } = data;
  const due = dueFrom(data);
  // A late policy needs a deadline: with no due date there is no policy either.
  const clearPolicy = latePolicy === null || (latePolicy === undefined && due === null);
  return {
    ...rest,
    ...(due !== undefined && { dueAt: due }),
    ...(clearPolicy && { latePolicy: Prisma.DbNull, lateCloseAt: null }),
    ...(latePolicy && { latePolicy: json(cleanLatePolicy(latePolicy)), lateCloseAt: closeAtOf(latePolicy) }),
    rubricRestartedAt: rubricRestartedAt === undefined ? undefined : rubricRestartedAt === null ? null : new Date(rubricRestartedAt),
  };
}

/** 400 when an attachment points at a file that is not in `files`. */
async function assertFilesExist(ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const found = await prisma.storedFile.count({ where: { id: { in: unique } } });
  if (found !== unique.length) throw new HttpError(400, "An attachment or frame points at a file that does not exist");
}
/** 400 unless the snapshot's document is a stored file whose type is JSON (the Figma file as the REST API gave it). */
async function assertSnapshotDocument(snapshot: { document: string } | null | undefined) {
  if (!snapshot) return;
  const file = await prisma.storedFile.findUnique({ where: { id: snapshotDocumentId(snapshot as Parameters<typeof snapshotDocumentId>[0]) }, select: { mimeType: true } });
  if (!file) throw new HttpError(400, "The snapshot's document is not a file in the system");
  if (!/^application\/(.+\+)?json$/i.test(file.mimeType)) throw new HttpError(400, "The snapshot's document must be a JSON file (application/json)");
}
const uploadIds = (list: AttachmentInput[] | null | undefined) => (list ?? []).filter((a) => a.source === "upload").map((a) => a.ref);

/** 400 when a late policy being saved doesn't fit the assignment's (new or current) deadline. */
function assertLatePolicy(policy: LatePolicy | null | undefined, dueAt: Date | null) {
  if (!policy) return;
  const problem = latePolicyProblem(policy, dueAt);
  if (problem) throw new HttpError(400, problem);
}

// Members of a course read its assignments. Creating, editing and deleting one is a course setting
// (canEditSettings); any staff may pick the grading mode, and announcing results (gradingFinalized)
// needs canPublishScores.
assignmentsRouter.get("/assignments", async (req, res) => {
  const courseId = courseFilter(await visibleCourses(principalOf(req)));
  const rows = await prisma.assignment.findMany({ where: courseId && { courseId }, include: withRubricIds, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toAssignment));
});

assignmentsRouter.get("/courses/:courseId/assignments", async (req, res) => {
  await requireMember(req, req.params.courseId);
  const rows = await prisma.assignment.findMany({ where: { courseId: req.params.courseId }, include: withRubricIds, orderBy: { createdAt: "asc" } });
  res.json(rows.map(toAssignment));
});

assignmentsRouter.get("/assignments/:id", async (req, res) => {
  const row = await prisma.assignment.findUniqueOrThrow({ where: { id: req.params.id }, include: withRubricIds });
  await requireMember(req, row.courseId);
  res.json(toAssignment(row));
});

assignmentsRouter.post("/courses/:courseId/assignments", async (req, res) => {
  await requireStaff(req, req.params.courseId, "canEditSettings");
  const { courseId: _ignored, ...data } = parse(assignmentCreate, req.body);
  assertLatePolicy(data.latePolicy, dueFrom(data) ?? null);
  await assertFilesExist(uploadIds(data.attachments));
  const row = await prisma.assignment.create({
    data: {
      ...assignmentData(data),
      courseId: req.params.courseId,
      ...(data.attachments?.length && { attachments: { create: attachmentRows(data.attachments) } }),
    },
    include: withRubricIds,
  });
  res.status(201).json(toAssignment(row));
});

assignmentsRouter.patch("/assignments/:id", async (req, res) => {
  const data = parse(assignmentUpdate, req.body);
  const current = await prisma.assignment.findUniqueOrThrow({ where: { id: req.params.id }, select: { courseId: true, gradingFinalized: true, dueAt: true, latePolicy: true, lateCloseAt: true } });
  const perms = await requireStaff(req, current.courseId);
  const announcing = data.gradingFinalized !== undefined && data.gradingFinalized !== current.gradingFinalized;
  if (announcing && !perms.canPublishScores) throw new HttpError(403, "You need the canPublishScores permission in this course");
  // Grading-side fields any staff may write; everything else (latePolicy included) is a course setting.
  const settings = Object.keys(data).filter((k) => !["gradingFinalized", "gradingMode", "rubricIds", "rubricRestartedAt"].includes(k));
  if (settings.length > 0 && !perms.canEditSettings) throw new HttpError(403, "You need the canEditSettings permission in this course");
  const due = dueFrom(data);
  assertLatePolicy(data.latePolicy, due !== undefined ? due : current.dueAt);
  await assertFilesExist(uploadIds(data.attachments));
  const row = await prisma.$transaction(async (tx) => {
    if (data.attachments !== undefined) await tx.assignmentAttachment.deleteMany({ where: { assignmentId: req.params.id } });
    const updated = await tx.assignment.update({
      where: { id: req.params.id },
      data: { ...assignmentData(data), ...(data.attachments?.length && { attachments: { create: attachmentRows(data.attachments) } }) },
      include: withRubricIds,
    });
    const entity = { entityType: "assignment", entityId: req.params.id, courseId: current.courseId };
    if (updated.gradingFinalized !== current.gradingFinalized) {
      await writeAudit(tx, req, {
        ...entity,
        action: updated.gradingFinalized ? "assignment.announce" : "assignment.unannounce",
        before: { gradingFinalized: current.gradingFinalized },
        after: { gradingFinalized: updated.gradingFinalized },
      });
    }
    const deadline = (d: { dueAt: Date | null; latePolicy: unknown; lateCloseAt: Date | null }) => ({
      dueAt: d.dueAt?.toISOString() ?? null,
      latePolicy: d.latePolicy ?? null,
      lateCloseAt: d.lateCloseAt?.toISOString() ?? null,
    });
    if (JSON.stringify(deadline(updated)) !== JSON.stringify(deadline(current))) {
      await writeAudit(tx, req, { ...entity, action: "assignment.deadline_change", before: deadline(current), after: deadline(updated) });
    }
    return updated;
  });
  res.json(toAssignment(row));
});

// Rubrics, submissions and student groups cascade-delete via their FKs.
assignmentsRouter.delete("/assignments/:id", async (req, res) => {
  const courseId = await courseOfAssignment(req.params.id);
  await requireStaff(req, courseId, "canEditSettings");
  // The files its attachments, its submissions' attachments and snapshots held go with it (unless something else still holds them).
  const storageKeys = await prisma.$transaction(async (tx) => {
    const gone = await tx.assignment.findUniqueOrThrow({
      where: { id: req.params.id },
      select: { name: true, maxPoints: true, dueAt: true, isExam: true, gradingFinalized: true, _count: { select: { submissions: true, rubrics: true } } },
    });
    const held = await filesHeldByAssignments(tx, { id: req.params.id });
    await tx.assignment.delete({ where: { id: req.params.id } });
    const keys = await deleteUnreferencedFiles(tx, held);
    await writeAudit(tx, req, {
      action: "assignment.delete", entityType: "assignment", entityId: req.params.id, courseId,
      before: { name: gone.name, maxPoints: gone.maxPoints, dueAt: gone.dueAt?.toISOString() ?? null, isExam: gone.isExam, gradingFinalized: gone.gradingFinalized, submissions: gone._count.submissions, rubrics: gone._count.rubrics, filesDeleted: keys.length },
    });
    return keys;
  });
  await deleteObjectsQuietly(storageKeys);
  res.status(204).end();
});

// ── Submissions ──────────────────────────────────────────────────────────────

const statusSchema = z.enum(["not_graded", "need_review", "graded"]);
const score = z.number().min(0).nullable();
export const submissionCreate = z.object({
  ...idOverride,
  assignmentId: z.string().optional(), // the path's assignmentId wins
  studentId: z.string().trim().min(1),
  // Accepted for older clients and ignored: the name and email shown are the student's own.
  studentName: z.string().optional(),
  email: z.string().optional(),
  submittedAt: z.iso.datetime(),
  attachments: attachmentList.nullish(),
  aiScore: score.default(null),
  instructorScore: score.default(null),
  instructorComment: z.string().default(""),
  criterionComments: criterionNotes.nullish(),
  criterionScores: criterionPoints.nullish(),
  aiCriterionScores: criterionPoints.nullish(),
  aiEvidence: aiEvidenceSchema.nullish(),
  snapshot: snapshotSchema.nullish(),
  status: statusSchema.default("not_graded"),
  groupId: z.string().min(1).nullish(),
});
// Exactly what the frontend's updateSubmission() may change.
export const submissionUpdate = z.object({
  aiScore: score,
  instructorScore: score,
  instructorComment: z.string(),
  criterionComments: criterionNotes.nullable(),
  criterionScores: criterionPoints.nullable(),
  aiCriterionScores: criterionPoints.nullable(),
  aiEvidence: aiEvidenceSchema.nullable(),
  snapshot: snapshotSchema.nullable(),
  status: statusSchema,
  attachments: attachmentList.nullable(),
}).partial();

const CRITERION_FIELDS = ["criterionScores", "criterionComments", "aiCriterionScores", "aiEvidence"] as const;
/** The per-criterion records a request carries (only the ones it names; null / {} means clear). */
const criterionDataOf = (data: CriterionData): CriterionData =>
  Object.fromEntries(CRITERION_FIELDS.filter((f) => f in data && data[f] !== undefined).map((f) => [f, data[f]]));

/**
 * The scalar columns a request sets. The per-criterion records, attachments and snapshot are rows of their own tables and are
 * written separately; the totals are worked out from the rows (applyCriterionData), not taken from the request.
 */
function submissionScalars(data: {
  status?: z.infer<typeof statusSchema>; submittedAt?: string; instructorComment?: string; groupId?: string | null | undefined; id?: string; studentId?: string;
}) {
  return {
    ...(data.id !== undefined && { id: data.id }),
    ...(data.studentId !== undefined && { studentId: data.studentId }),
    ...(data.instructorComment !== undefined && { instructorComment: data.instructorComment }),
    ...(data.groupId !== undefined && { groupId: data.groupId }),
    ...(data.status && { status: submissionStatus.toDb(data.status) }),
    ...(data.submittedAt && { submittedAt: new Date(data.submittedAt) }),
  };
}

// Who sees which submission:
// - staff of the course (and admins): everything;
// - a student: their own and their teammates' — with scores and feedback hidden until the results
//   are announced (gradingFinalized; the status stays, so a graded one stays locked) — and, once
//   announced, everyone else's graded score with nothing that says whose it is (for the class
//   min / average / max on the student's page).

/** What every read of a submission loads: the student name, its attachments, snapshot and marks, and the assignment deadline and state. */
const submissionInclude = {
  ...withStudent,
  ...withAttachments,
  ...withSnapshot,
  ...withScores,
  assignment: { select: { courseId: true, gradingFinalized: true, dueAt: true, isExam: true } },
} as const;
type SubmissionWithAssignment = Prisma.SubmissionGetPayload<{ include: typeof submissionInclude }>;
type Team = { id: string; assignmentId: string; memberStudentIds: string[] };

/** The teams `me` is on (for `assignmentIds`, or every assignment). */
async function teamsOf(me: string, assignmentIds?: string[]): Promise<Team[]> {
  const rows = await prisma.studentGroup.findMany({
    where: { members: { some: { studentId: me } }, ...(assignmentIds && { assignmentId: { in: assignmentIds } }) },
    select: { id: true, assignmentId: true, ...withMembers },
  });
  return rows.map((g) => ({ id: g.id, assignmentId: g.assignmentId, memberStudentIds: g.members.map((m) => m.studentId) }));
}

function isTeammates(me: string, sub: { assignmentId: string; studentId: string; groupId: string | null }, teams: Team[]) {
  if (sub.studentId === me) return true;
  return teams.some(
    (g) => g.assignmentId === sub.assignmentId && (g.id === sub.groupId || g.memberStudentIds.includes(sub.studentId)),
  );
}

function forStudent(me: string, teams: Team[], s: SubmissionWithAssignment) {
  // The AI's own marks and its evidence are never shown to students, announced or not (API_CONTRACT): only the instructor's rows stay.
  const sub = { ...s, criterionScores: s.criterionScores.filter((r) => r.source === "instructor") };
  const announced = s.assignment.gradingFinalized;
  if (isTeammates(me, sub, teams)) {
    if (sub.status !== "graded" || announced) return toSubmission(sub);
    return toSubmission({ ...sub, aiScore: null, instructorScore: null, instructorComment: "", criterionScores: [] });
  }
  if (!announced || sub.status !== "graded") return null;
  return {
    ...toSubmission({
      ...sub, attachments: [], instructorComment: "", snapshot: null, // someone else's work: no copy of it either
      criterionScores: [], groupId: null,
    }),
    studentId: "", studentName: "", email: "", // nothing that says whose it is
  };
}

/**
 * Someone else's graded work in a course whose results are announced, as a student sees it: the score and nothing that says whose
 * it is or what it holds. Only the columns this needs are read — no attachments, snapshot or per-criterion marks (see the second
 * query of listSubmissions). The result is the same as forStudent gives for such a row.
 */
const otherStudentsSelect = {
  id: true,
  assignmentId: true,
  submittedAt: true,
  status: true,
  aiScore: true,
  instructorScore: true,
  rubricVersionId: true,
  updatedAt: true,
  assignment: { select: { dueAt: true, isExam: true } },
} as const;
type OtherStudentsRow = Prisma.SubmissionGetPayload<{ select: typeof otherStudentsSelect }>;

function maskedOthers(r: OtherStudentsRow) {
  return {
    ...toSubmission({
      ...r,
      studentId: "", groupId: null, instructorComment: "", createdAt: r.updatedAt,
      student: { user: { name: "", email: "" } },
      attachments: [], snapshot: null, criterionScores: [],
    }),
    studentId: "", studentName: "", email: "", // nothing that says whose it is
  };
}

const byTime = <T extends { submittedAt: string; id: string }>(x: T, y: T) =>
  x.submittedAt < y.submittedAt ? -1 : x.submittedAt > y.submittedAt ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0;

/**
 * Admin: everything. Otherwise per course the caller is in: staff get everything; a student gets (1) their own and their teammates'
 * work in full (forStudent hides scores until announced), and (2) other people's work only when it is graded and the results are
 * announced, read as scores alone. Oldest first.
 */
async function listSubmissions(p: Principal, where: { assignmentId?: string }) {
  const v = await visibleCourses(p);
  const base = where.assignmentId ? { assignmentId: where.assignmentId } : {};
  const order = [{ submittedAt: "asc" as const }, { id: "asc" as const }];
  if (v === "all") {
    const rows = await prisma.submission.findMany({ where: base, include: submissionInclude, orderBy: order });
    return rows.map(toSubmission);
  }
  const out: { submittedAt: string; id: string }[] = [];
  const staffCourses = [...v.staff.keys()];
  if (staffCourses.length > 0) {
    const rows = await prisma.submission.findMany({ where: { ...base, assignment: { courseId: { in: staffCourses } } }, include: submissionInclude, orderBy: order });
    out.push(...rows.map(toSubmission));
  }
  const studentCourses = [...v.student];
  const me = p.student?.studentId ?? "";
  if (studentCourses.length > 0 && me) {
    // theirs: their own submissions and the teammates' (the same rule as isTeammates). groupId is null for most rows, and a bare
    // `group_id = x` is NULL (not false) there — which would make NOT(...) drop those rows — hence the IS NOT NULL beside it.
    const teams = await teamsOf(me);
    const theirs = {
      OR: [
        { studentId: me },
        ...teams.map((g) => ({ assignmentId: g.assignmentId, OR: [{ AND: [{ groupId: { not: null } }, { groupId: g.id }] }, { studentId: { in: g.memberStudentIds } }] })),
      ],
    };
    const mine = await prisma.submission.findMany({ where: { ...base, assignment: { courseId: { in: studentCourses } }, ...theirs }, include: submissionInclude, orderBy: order });
    out.push(...mine.map((r) => forStudent(me, teams, r)).filter((s) => s !== null));
    const others = await prisma.submission.findMany({
      where: { ...base, assignment: { courseId: { in: studentCourses }, gradingFinalized: true }, status: "graded", NOT: theirs },
      select: otherStudentsSelect,
      orderBy: order,
    });
    out.push(...others.map(maskedOthers));
  }
  return out.sort(byTime);
}

assignmentsRouter.get("/submissions", async (req, res) => {
  res.json(await listSubmissions(principalOf(req), {}));
});

assignmentsRouter.get("/assignments/:id/submissions", async (req, res) => {
  await requireMember(req, await courseOfAssignment(req.params.id));
  res.json(await listSubmissions(principalOf(req), { assignmentId: req.params.id }));
});

// Every change of a score of this submission — a criterion's mark or its total — oldest first: who, from what to what, and when.
const CHANGE_SOURCE_TO_API = {
  ai: "ai", instructor: "instructor", csvImport: "csv_import", latePenalty: "late_penalty", resubmissionReset: "resubmission_reset", rubricRestart: "rubric_restart",
} as const;
assignmentsRouter.get("/submissions/:id/score-history", async (req, res) => {
  const sub = await prisma.submission.findUniqueOrThrow({ where: { id: req.params.id }, select: { assignment: { select: { courseId: true } } } });
  await requireStaff(req, sub.assignment.courseId);
  const rows = await prisma.scoreChange.findMany({
    where: { submissionId: req.params.id },
    include: { criterion: { select: { name: true } }, changedBy: { select: { id: true, name: true } } },
    orderBy: [{ changedAt: "asc" }, { id: "asc" }],
  });
  res.json(
    rows.map((r) => ({
      id: r.id,
      criterionId: r.criterionKey, // null = the submission's total
      criterionName: r.criterion?.name ?? null,
      source: CHANGE_SOURCE_TO_API[r.source],
      changedBy: r.changedBy,
      oldScore: r.oldScore,
      newScore: r.newScore,
      oldLevel: r.oldLevel,
      newLevel: r.newLevel,
      reason: r.reason,
      changedAt: r.changedAt.toISOString(),
    })),
  );
});

/** A student hands in for themself — or, on a group assignment, for a teammate. Returns their team. */
async function assertMayHandIn(me: string, assignmentId: string, target: string) {
  const assignment = await prisma.assignment.findUniqueOrThrow({ where: { id: assignmentId }, select: { isExam: true, submissionType: true } });
  if (assignment.isExam) throw new HttpError(403, "An exam isn't handed in");
  if (assignment.submissionType !== "group") {
    if (target !== me) throw new HttpError(403, "You can only hand in your own work");
    return null;
  }
  const team = (await teamsOf(me, [assignmentId]))[0];
  if (!team) throw new HttpError(400, "Form a team first");
  if (!team.memberStudentIds.includes(target)) throw new HttpError(403, "That student isn't on your team");
  return team;
}

// One submission per student per assignment (409 on a second one — resubmitting is a PATCH).
// Staff may write any field (exam scores, CSV imports). A student only hands work in: whose it is,
// when, and the scores are set here, never taken from the request.
assignmentsRouter.post("/assignments/:id/submissions", async (req, res) => {
  const courseId = await courseOfAssignment(req.params.id);
  const access = await requireMember(req, courseId);
  const { assignmentId: _ignored, ...data } = parse(submissionCreate, req.body);
  if (access.staff) {
    await requireMayGrade(req, courseId, req.params.id);
    await assertFilesExist(uploadIds(data.attachments));
    await assertSnapshotDocument(data.snapshot);
    const actor = principalOf(req).userId;
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.submission.create({
        data: {
          ...submissionScalars(data),
          studentId: data.studentId,
          submittedAt: new Date(data.submittedAt),
          aiScore: data.aiScore,
          instructorScore: data.instructorScore,
          assignmentId: req.params.id,
          ...(data.attachments?.length && { attachments: { create: attachmentRows(data.attachments) } }),
          ...(data.snapshot && { snapshot: { create: snapshotCreate(data.snapshot) } }),
        },
        select: { id: true },
      });
      // Marks make the totals (what a staff-created submission is for: imports of exam marks and so on).
      const applied = await applyCriterionData(tx, {
        submissionId: created.id, assignmentId: req.params.id, actorUserId: actor, source: "csvImport",
        data: criterionDataOf(data), client: { instructorScore: data.instructorScore, aiScore: data.aiScore },
      });
      const totals = { instructorScore: applied.instructorScore ?? null, aiScore: applied.aiScore ?? null };
      if (totals.instructorScore !== data.instructorScore || totals.aiScore !== data.aiScore) {
        await tx.submission.update({ where: { id: created.id }, data: totals });
      }
      await logTotalChange(tx, { submissionId: created.id, actorUserId: actor, source: "csvImport" }, null, totals.instructorScore);
      await logTotalChange(tx, { submissionId: created.id, actorUserId: actor, source: "ai" }, null, totals.aiScore);
      return tx.submission.findUniqueOrThrow({ where: { id: created.id }, include: submissionInclude });
    });
    res.status(201).json(toSubmission(row));
    return;
  }
  const me = principalOf(req).student!.studentId;
  const team = await assertMayHandIn(me, req.params.id, data.studentId);
  const enrolled = await prisma.enrollment.findUnique({
    where: { courseId_studentId: { courseId, studentId: data.studentId } },
    select: { enrollmentStatus: true },
  });
  if (!enrolled || enrolled.enrollmentStatus === "withdrawn") throw new HttpError(403, "That student isn't enrolled in this course");
  await assertFilesExist(uploadIds(data.attachments));
  const row = await prisma.submission.create({
    data: {
      ...(data.id && { id: data.id }),
      assignmentId: req.params.id,
      studentId: data.studentId,
      submittedAt: new Date(),
      ...(data.attachments?.length && { attachments: { create: attachmentRows(data.attachments) } }),
      status: "notGraded",
      groupId: team?.id ?? null,
    },
    include: submissionInclude,
  });
  res.status(201).json(toSubmission(row));
});

// What a student may change when resubmitting.
const STUDENT_RESUBMIT = new Set(["attachments", "status"]);

/**
 * A student's resubmission (new attachments) replaces the earlier work, so its result goes with it
 * (API_CONTRACT "Submit / grading window"): new submittedAt, not graded, no scores or comments — the marks themselves are cleared by
 * resetScores (and recorded in the score history).
 */
const resubmission = () => ({
  submittedAt: new Date(),
  status: "notGraded" as const,
  aiScore: null,
  instructorScore: null,
  instructorComment: "",
});

assignmentsRouter.patch("/submissions/:id", async (req, res) => {
  const data = parse(submissionUpdate, req.body);
  const current = await prisma.submission.findUniqueOrThrow({
    where: { id: req.params.id },
    select: { assignmentId: true, studentId: true, status: true, instructorScore: true, aiScore: true, assignment: { select: { courseId: true, rubricRestartedAt: true } } },
  });
  const access = await requireMember(req, current.assignment.courseId);
  if (access.staff) await requireMayGrade(req, current.assignment.courseId, current.assignmentId);
  if (!access.staff) {
    const me = principalOf(req).student!.studentId;
    await assertMayHandIn(me, current.assignmentId, current.studentId);
    const other = Object.keys(data).filter((k) => !STUDENT_RESUBMIT.has(k));
    if (other.length > 0) throw new HttpError(403, `Only staff can change: ${other.join(", ")}`);
    if (data.status !== undefined && data.status !== "not_graded") throw new HttpError(403, "Only staff can grade");
    if (current.status === "graded") throw new HttpError(409, "This submission has already been graded");
  }
  await assertFilesExist(uploadIds(data.attachments));
  await assertSnapshotDocument(data.snapshot);
  // A student sending attachments is resubmitting: the server sets the time and clears the earlier result (and the snapshot,
  // which the system takes anew of the new work).
  const resubmitting = !access.staff && data.attachments !== undefined;
  const actor = principalOf(req).userId;
  const row = await prisma.$transaction(async (tx) => {
    if (resubmitting || data.snapshot !== undefined) await tx.submissionSnapshot.deleteMany({ where: { submissionId: req.params.id } });
    if (data.attachments !== undefined) await tx.submissionAttachment.deleteMany({ where: { submissionId: req.params.id } });
    let scalars: Record<string, unknown>;
    if (resubmitting) {
      await resetScores(tx, { submissionId: req.params.id, actorUserId: actor, oldInstructor: current.instructorScore, oldAi: current.aiScore });
      scalars = resubmission();
    } else {
      const { aiScore, instructorScore, ...rest } = data;
      // snapshot first (the AI's evidence points at its frames), then the marks, then the totals they make
      if (data.snapshot) {
        await tx.submissionSnapshot.create({ data: { submissionId: req.params.id, ...snapshotCreate(data.snapshot) } });
      }
      const applied = await applyCriterionData(tx, {
        submissionId: req.params.id, assignmentId: current.assignmentId, actorUserId: actor,
        data: criterionDataOf(data), client: { instructorScore, aiScore }, restarted: current.assignment.rubricRestartedAt !== null,
      });
      scalars = {
        ...submissionScalars(rest),
        ...(applied.instructorScore !== undefined && { instructorScore: applied.instructorScore }),
        ...(applied.aiScore !== undefined && { aiScore: applied.aiScore }),
      };
      if (applied.instructorScore !== undefined) {
        await logTotalChange(tx, { submissionId: req.params.id, actorUserId: actor, source: current.assignment.rubricRestartedAt && applied.instructorScore === null ? "rubricRestart" : "instructor" }, current.instructorScore, applied.instructorScore);
      }
      if (applied.aiScore !== undefined) {
        await logTotalChange(tx, { submissionId: req.params.id, actorUserId: actor, source: current.assignment.rubricRestartedAt && applied.aiScore === null ? "rubricRestart" : "ai" }, current.aiScore, applied.aiScore);
      }
    }
    return tx.submission.update({
      where: { id: req.params.id },
      data: { ...scalars, ...(data.attachments?.length && { attachments: { create: attachmentRows(data.attachments) } }) },
      include: submissionInclude,
    });
  });
  res.json(toSubmission(row));
});
