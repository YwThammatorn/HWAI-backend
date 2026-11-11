// Validation + serialization for course content (rosters, grading categories, assignments, rubrics,
// submissions, student groups). Shapes mirror HWAI-frontend/src/lib/{students,gradingCategories,assignments,studentGroups}.ts.
import { z } from "zod";
import type {
  Assignment,
  Enrollment,
  GradingCategory,
  StudentGroup,
  Submission,
  User,
} from "../generated/prisma/client.js";
import { toCriterionData } from "./scores.js";

// ── Enum mapping (API values that aren't valid identifiers) ──────────────────

const bimap = <A extends string, D extends string>(pairs: Record<A, D>) => {
  const toDb = pairs;
  const toApi = Object.fromEntries(Object.entries(pairs).map(([a, d]) => [d, a])) as Record<D, A>;
  return { toDb: (a: A) => toDb[a], toApi: (d: D) => toApi[d] };
};

export const enrollmentStatus = bimap({ enrolled: "enrolled", withdrawn: "withdrawn" } as const);
export const submissionStatus = bimap({ not_graded: "notGraded", need_review: "needReview", graded: "graded" } as const);

// ── Shared JSON shapes ───────────────────────────────────────────────────────
// Loose objects: fields the frontend adds later are kept, not silently dropped from the stored JSON.

/** What the frontend calls an attachment: an upload (`ref` = the file's id in `files`) or a link (`ref` = its address). */
export const attachmentSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["file", "image", "link"]),
  name: z.string(),
  source: z.enum(["upload", "url"]),
  ref: z.string().min(1),
});
export const attachmentList = z.array(attachmentSchema).refine((l) => new Set(l.map((a) => a.id)).size === l.length, "attachment ids must be unique");
export type AttachmentInput = z.infer<typeof attachmentSchema>;

/** Stored as rows (submission_attachments / assignment_attachments): `create` data for a nested write, in order. */
export const attachmentRows = (list: AttachmentInput[]) =>
  list.map((a, position) => ({
    clientId: a.id,
    position,
    kind: a.kind,
    name: a.name,
    ...(a.source === "upload" ? { fileId: a.ref } : { url: a.ref }),
  }));

/** `include` for a query that reads attachments back, in order. */
export const withAttachments = { attachments: { orderBy: { position: "asc" } } } as const;
type AttachmentRow = { clientId: string; kind: AttachmentInput["kind"]; name: string; fileId: string | null; url: string | null };
export const toAttachments = (rows: AttachmentRow[]) =>
  rows.map((r) => ({ id: r.clientId, kind: r.kind, name: r.name, source: r.fileId ? ("upload" as const) : ("url" as const), ref: (r.fileId ?? r.url) as string }));

// ── Snapshot: the frozen copy of a linked Figma file — its JSON (a stored file) and its top-level frames ──

/** A snapshot's document is a stored file: /api/files/<id> (what the API gives out) or just the id. */
export const FILE_URL_PREFIX = "/api/files/";
const fileIdOf = (ref: string) => (ref.startsWith(FILE_URL_PREFIX) ? ref.slice(FILE_URL_PREFIX.length) : ref);
export const snapshotSchema = z.object({
  takenAt: z.iso.datetime({ offset: true }),
  sourceUrl: z.string().max(2000).optional(),
  figmaFileKey: z.string().min(1).max(200).optional(),
  figmaVersion: z.string().min(1).max(200).optional(),
  document: z.string().min(1).max(2000).regex(/^(\/api\/files\/)?[A-Za-z0-9-]+$/, "document must be a stored file: /api/files/<id>"),
  // A frame is its Figma node id, a name and (optionally) its size; an image sent by an older client is ignored.
  frames: z
    .array(z.object({ id: z.string().min(1).max(200), name: z.string().max(500), width: z.number().positive().optional(), height: z.number().positive().optional() }))
    .max(500)
    .refine((fs) => new Set(fs.map((f) => f.id)).size === fs.length, "frame ids must be unique"),
});
export type SnapshotInput = z.infer<typeof snapshotSchema>;
export const snapshotDocumentId = (s: SnapshotInput) => fileIdOf(s.document);

/** `create` data for a snapshot (a nested write on a submission). */
export const snapshotCreate = (s: SnapshotInput) => ({
  takenAt: new Date(s.takenAt),
  sourceUrl: s.sourceUrl ?? null,
  figmaFileKey: s.figmaFileKey ?? null,
  figmaVersion: s.figmaVersion ?? null,
  documentFileId: snapshotDocumentId(s),
  frames: { create: s.frames.map((f, position) => ({ frameKey: f.id, position, name: f.name, width: f.width ?? null, height: f.height ?? null })) },
});

/** `include` for a query that reads the snapshot back: its frames in order. */
export const withSnapshot = { snapshot: { include: { frames: { orderBy: { position: "asc" } } } } } as const;
type SnapshotRow = {
  takenAt: Date; sourceUrl: string | null; figmaFileKey: string | null; figmaVersion: string | null; documentFileId: string;
  frames: { frameKey: string; name: string; width: number | null; height: number | null }[];
};
export const toSnapshot = (s: SnapshotRow | null) =>
  s && {
    takenAt: s.takenAt.toISOString(),
    ...(s.sourceUrl !== null && { sourceUrl: s.sourceUrl }),
    ...(s.figmaFileKey !== null && { figmaFileKey: s.figmaFileKey }),
    ...(s.figmaVersion !== null && { figmaVersion: s.figmaVersion }),
    document: `${FILE_URL_PREFIX}${s.documentFileId}`,
    frames: s.frames.map((f) => ({ id: f.frameKey, name: f.name, ...(f.width !== null && { width: f.width }), ...(f.height !== null && { height: f.height }) })),
  };

export const criterionSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  description: z.string(),
  maxPoints: z.number().min(0),
  weight: z.number().min(0),
  levels: z.array(z.looseObject({ label: z.string(), description: z.string() })),
});

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
export const idOverride = { id: z.string().min(1).optional() };
/** A moment with an offset or Z, e.g. 2026-11-20T12:00:00+07:00. */
export const isoMoment = z.iso.datetime({ offset: true });

// Deadlines are moments (assignments.due_at, late_close_at). The older date-only form means "the end of that day, Thai time".
const THAI_OFFSET_MS = 7 * 3600 * 1000;
/** The Thai calendar date (YYYY-MM-DD) a moment falls on. */
export const thaiDate = (d: Date) => new Date(d.getTime() + THAI_OFFSET_MS).toISOString().slice(0, 10);
/** 23:59:59 Thai time on a YYYY-MM-DD date. */
export const endOfThaiDay = (ymd: string) => new Date(`${ymd}T23:59:59+07:00`);

// ── Late policy (HWAI-frontend src/lib/assignments.ts LatePolicy, API_CONTRACT "Late policy / deduction") ──

export const latePolicySchema = z.object({
  closeAt: isoMoment.optional(), // until when late work is accepted — after the deadline; wins over closeDate
  closeDate: isoDate.optional(), // the same as a day (the end of it, Thai time); kept for older clients
  mode: z.enum(["none", "perDay", "tiers", "flat"]),
  unit: z.enum(["percent", "points"]),
  amount: z.number().optional(),
  cap: z.number().optional(),
  tiers: z.array(z.object({ untilDay: z.number(), amount: z.number() })).optional(),
});
export type LatePolicy = z.infer<typeof latePolicySchema>;
/** What is stored in late_policy: the policy without its closing time (that is late_close_at). */
export type StoredLatePolicy = Omit<LatePolicy, "closeAt" | "closeDate">;

/** When a policy accepts late work until: closeAt, else the end of closeDate (Thai time). Null when it names neither. */
export const closeAtOf = (p: Pick<LatePolicy, "closeAt" | "closeDate">): Date | null =>
  p.closeAt ? new Date(p.closeAt) : p.closeDate ? endOfThaiDay(p.closeDate) : null;

/** What is wrong with a policy, as the frontend's latePolicyProblem — null when it is fine. */
export function latePolicyProblem(p: LatePolicy, dueAt: Date | null): string | null {
  if (!dueAt) return "A late policy needs a due date";
  const closeAt = closeAtOf(p);
  if (!closeAt) return "latePolicy needs a closeAt (or closeDate)";
  if (closeAt.getTime() <= dueAt.getTime()) return "latePolicy.closeDate must be after the due date";
  const ok = (n: number | undefined) => typeof n === "number" && Number.isFinite(n) && n >= 0 && (p.unit === "points" || n <= 100);
  const amountRule = p.unit === "percent" ? "between 0 and 100 (percent)" : "0 or more (points)";
  if (p.mode === "flat" && !ok(p.amount)) return `latePolicy.amount must be ${amountRule}`;
  if (p.mode === "perDay" && (!ok(p.amount) || (p.cap !== undefined && !ok(p.cap)))) return `latePolicy.amount and cap must be ${amountRule}`;
  if (p.mode === "tiers") {
    const ts = p.tiers ?? [];
    if (ts.length === 0 || ts.some((x) => !Number.isInteger(x.untilDay) || x.untilDay < 1 || !ok(x.amount))) {
      return `latePolicy.tiers needs at least one tier, each with a whole untilDay of 1 or more and an amount ${amountRule}`;
    }
    if (new Set(ts.map((x) => x.untilDay)).size !== ts.length) return "latePolicy.tiers can't repeat an untilDay";
  }
  return null;
}

/** Only the fields the chosen mode uses, tiers sorted — what is stored (the frontend's cleanLatePolicy), closing time aside. */
export function cleanLatePolicy(p: LatePolicy): StoredLatePolicy {
  const base = { mode: p.mode, unit: p.unit };
  if (p.mode === "none") return base;
  if (p.mode === "flat") return { ...base, amount: p.amount ?? 0 };
  if (p.mode === "perDay") return { ...base, amount: p.amount ?? 0, ...(p.cap !== undefined && { cap: p.cap }) };
  return { ...base, tiers: [...(p.tiers ?? [])].sort((x, y) => x.untilDay - y.untilDay) };
}

// ── Serializers ──────────────────────────────────────────────────────────────

/** Drop keys whose value is null/undefined so OPTIONAL fields come out as `undefined` on the client. */
function compact<T extends Record<string, unknown>>(obj: T) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], null>;
  };
}

const iso = (d: Date) => d.toISOString();
const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** `include` for a submission's assignment: what lateness is judged by. */
export const withDue = { assignment: { select: { dueAt: true, isExam: true } } } as const;
type Due = { dueAt: Date | null; isExam: boolean };

/** Late — handed in after the deadline (the frontend's daysLate > 0). Exams and work without a due date are never late. */
export function isLate(submittedAt: Date, a: Due | undefined): boolean {
  if (!a || a.isExam || !a.dueAt) return false;
  return submittedAt.getTime() > a.dueAt.getTime();
}

/** latePolicy as the API gives it: the stored part plus the closing time, as a moment and as a Thai date. */
export function toLatePolicy(policy: unknown, lateCloseAt: Date | null) {
  if (policy === null || policy === undefined || !lateCloseAt) return null;
  return { closeAt: iso(lateCloseAt), closeDate: thaiDate(lateCloseAt), ...(policy as StoredLatePolicy) };
}

/** `include` for a roster row or a submission: the name and email shown are the student's own. */
export const withStudent = { student: { select: { user: { select: { name: true, email: true } } } } } as const;
type WithStudentName = { student: { user: Pick<User, "name" | "email"> } };

export function toEnrollment(e: Enrollment & WithStudentName) {
  return compact({
    id: e.id,
    courseId: e.courseId,
    studentId: e.studentId,
    name: e.student.user.name,
    email: e.student.user.email,
    enrollmentStatus: e.enrollmentStatus ? enrollmentStatus.toApi(e.enrollmentStatus) : null,
  });
}

export function toGradingCategory(c: GradingCategory) {
  return {
    id: c.id,
    courseId: c.courseId,
    name: c.name,
    weight: c.weight,
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
  };
}

/** `include` for an assignment query: `rubricIds` is the assignment's rubrics, oldest first. */
export const withRubricIds = { rubrics: { select: { id: true }, orderBy: { createdAt: "asc" } }, ...withAttachments } as const;

export function toAssignment(a: Assignment & { rubrics: { id: string }[]; attachments: AttachmentRow[] }) {
  return {
    ...compact({
      id: a.id,
      courseId: a.courseId,
      name: a.name,
      description: a.description,
      attachments: a.attachments.length > 0 ? toAttachments(a.attachments) : null,
      dueAt: a.dueAt ? iso(a.dueAt) : null,
      dueDate: a.dueAt ? thaiDate(a.dueAt) : null, // the same day as a Thai date, for older clients
      maxPoints: a.maxPoints,
      categoryId: a.categoryId,
      acceptsFiles: a.acceptsFiles,
      fileTypes: a.fileTypes,
      submissionType: a.submissionType,
      rubricIds: a.rubrics.map((r) => r.id),
      gradingFinalized: a.gradingFinalized,
      isExam: a.isExam,
      gradingMode: a.gradingMode,
      latePolicy: toLatePolicy(a.latePolicy, a.lateCloseAt),
      rubricRestartedAt: a.rubricRestartedAt ? iso(a.rubricRestartedAt) : null,
      createdAt: iso(a.createdAt),
      updatedAt: iso(a.updatedAt),
    }),
    maxGroupSize: a.maxGroupSize, // number | null on the frontend — null is meaningful, keep it
  };
}

/** `assignment` (with its due date) decides `late`; without it, nothing is late. */
export function toSubmission(
  s: Submission & WithStudentName & { assignment?: Due; attachments: AttachmentRow[]; snapshot: SnapshotRow | null; criterionScores: Parameters<typeof toCriterionData>[0] },
) {
  const marks = toCriterionData(s.criterionScores);
  return {
    ...compact({
      id: s.id,
      assignmentId: s.assignmentId,
      studentId: s.studentId,
      studentName: s.student.user.name,
      email: s.student.user.email,
      submittedAt: iso(s.submittedAt),
      attachments: s.attachments.length > 0 ? toAttachments(s.attachments) : null,
      instructorComment: s.instructorComment,
      criterionComments: marks.criterionComments,
      criterionScores: marks.criterionScores,
      aiCriterionScores: marks.aiCriterionScores,
      aiEvidence: marks.aiEvidence,
      snapshot: toSnapshot(s.snapshot),
      rubricVersionId: s.rubricVersionId, // the version of the rubric its marks were given against (see GET /rubrics/:id/versions)
      status: submissionStatus.toApi(s.status),
      groupId: s.groupId,
      updatedAt: iso(s.updatedAt),
    }),
    ...(isLate(s.submittedAt, s.assignment) && { late: true }), // computed, never stored
    // `number | null` / `string | null` on the frontend, which checks `!== null` — keep the nulls.
    aiScore: s.aiScore,
    instructorScore: s.instructorScore,
  };
}

/** `include` for a team query: its members, by student ID. */
export const withMembers = { members: { select: { studentId: true }, orderBy: { studentId: "asc" } } } as const;

export function toStudentGroup(g: StudentGroup & { members: { studentId: string }[] }) {
  return {
    id: g.id,
    assignmentId: g.assignmentId,
    courseId: g.courseId,
    name: g.name,
    memberStudentIds: g.members.map((m) => m.studentId),
    createdAt: iso(g.createdAt),
    updatedAt: iso(g.updatedAt),
  };
}
