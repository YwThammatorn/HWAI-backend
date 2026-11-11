// The audit log (table audit_logs): who did what, to what, and how it looked before and after. Written with the same
// transaction client as the change itself, so a change and its record stand or fall together.
import type { Request } from "express";
import { Prisma } from "../generated/prisma/client.js";
import { principalOf } from "./auth.js";

type Db = Prisma.TransactionClient;

export interface AuditEntry {
  /** "<entity>.<verb>", e.g. assignment.announce, section_role.add. */
  action: string;
  entityType: string;
  entityId?: string | null;
  courseId?: string | null;
  /** The data as it was / as it became — a picture, so keep it small and plain. */
  before?: unknown;
  after?: unknown;
}

const json = (v: unknown) => (v === undefined || v === null ? Prisma.DbNull : (JSON.parse(JSON.stringify(v)) as Prisma.InputJsonValue));

/** Records `entry` as the signed-in caller (or nobody, e.g. a script). */
export async function writeAudit(db: Db, actor: Request | string | null, entry: AuditEntry) {
  const actorUserId = actor === null ? null : typeof actor === "string" ? actor : principalOf(actor).userId;
  await db.auditLog.create({
    data: {
      actorUserId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      courseId: entry.courseId ?? null,
      before: json(entry.before),
      after: json(entry.after),
    },
  });
}
