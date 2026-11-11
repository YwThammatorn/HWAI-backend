// Reading the audit log (src/lib/audit.ts). An admin reads everything; a teacher or co-teacher (canEditSettings) reads the log of
// their own courses; nobody else reads it. There is no way to write, change or delete a row through the API.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { HttpError, parse } from "../lib/http.js";
import { visibleCourses } from "../lib/access.js";
import { principalOf } from "../lib/auth.js";

export const auditLogsRouter = Router();

const query = z.object({
  courseId: z.string().min(1).optional(),
  entityType: z.string().min(1).optional(),
  entityId: z.string().min(1).optional(),
  action: z.string().min(1).optional(),
  actorUserId: z.string().min(1).optional(),
  before: z.iso.datetime({ offset: true }).optional(), // only entries older than this (the cursor for the next page)
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

auditLogsRouter.get("/audit-logs", async (req, res) => {
  const q = parse(query, req.query);
  const p = principalOf(req);
  let courseFilter: { in: string[] } | string | undefined;
  if (!p.admin) {
    const v = await visibleCourses(p);
    const mine = v === "all" ? [] : [...v.staff].filter(([, perms]) => perms.canEditSettings).map(([id]) => id);
    if (mine.length === 0) throw new HttpError(403, "Only admins and a course's teachers can read the audit log");
    if (q.courseId && !mine.includes(q.courseId)) throw new HttpError(403, "You can only read the audit log of your own courses");
    courseFilter = q.courseId ?? { in: mine };
  } else if (q.courseId) {
    courseFilter = q.courseId;
  }
  const rows = await prisma.auditLog.findMany({
    where: {
      ...(courseFilter !== undefined && { courseId: courseFilter }),
      ...(q.entityType && { entityType: q.entityType }),
      ...(q.entityId && { entityId: q.entityId }),
      ...(q.action && { action: q.action }),
      ...(q.actorUserId && { actorUserId: q.actorUserId }),
      ...(q.before && { createdAt: { lt: new Date(q.before) } }),
    },
    include: { actor: { select: { id: true, name: true, email: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit,
  });
  res.json(
    rows.map((r) => ({
      id: r.id,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId,
      courseId: r.courseId,
      actor: r.actor,
      before: r.before,
      after: r.after,
      createdAt: r.createdAt.toISOString(),
    })),
  );
});
