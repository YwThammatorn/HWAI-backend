// Uploaded files. The bytes live in S3-compatible object storage (lib/storage.ts) and always travel through this API —
// the bucket is private. The table `files` has each file's name, type, size, uploader and the object's key.
// Used by assignment attachments, submissions and teaching materials: their `ref` is the file id when `source` is "upload".
//
// Upload: POST /api/files with the raw file as the body, its type in Content-Type and its name
// (URI-encoded) in X-File-Name. Returns { id, name, mimeType, size }. The body is streamed to storage, never held whole.
import { randomUUID } from "node:crypto";
import { Transform, pipeline } from "node:stream";
import { pipeline as pipelineAsync } from "node:stream/promises";
import { Router } from "express";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../lib/http.js";
import { principalOf } from "../lib/auth.js";
import { deleteObjectsQuietly, getObject, putObject, storageKeyOf } from "../lib/storage.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;

const tooLarge = () => new HttpError(413, `Too large (limit ${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB)`);

export const filesRouter = Router();

filesRouter.post("/files", async (req, res) => {
  const declared = req.get("content-length");
  if (declared !== undefined && Number(declared) > MAX_FILE_BYTES) {
    res.set("Connection", "close");
    throw tooLarge();
  }
  if (declared === "0") throw new HttpError(400, "Send the file as the request body");
  let name = "file";
  try {
    name = decodeURIComponent(req.get("x-file-name") ?? "") || name;
  } catch {
    throw new HttpError(400, "X-File-Name must be URI-encoded");
  }
  const mimeType = req.get("content-type")?.split(";")[0].trim() || "application/octet-stream";

  const id = randomUUID();
  const storageKey = storageKeyOf(id);
  // Counts the bytes as they pass and stops the upload the moment the file is over the limit.
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _enc, done) {
      size += chunk.length;
      if (size > MAX_FILE_BYTES) {
        res.set("Connection", "close");
        done(tooLarge());
        return;
      }
      done(null, chunk);
    },
  });
  pipeline(req, counter, () => undefined); // an aborted request or a too-large body destroys `counter`, which ends the upload

  // The object first, then the row; if the row can't be written the object goes again.
  await putObject(storageKey, counter, mimeType);
  if (size === 0) {
    await deleteObjectsQuietly([storageKey]);
    throw new HttpError(400, "Send the file as the request body");
  }
  try {
    const row = await prisma.storedFile.create({
      data: { id, name, mimeType, size, storageKey, uploadedByUserId: principalOf(req).userId },
      select: { id: true, name: true, mimeType: true, size: true },
    });
    res.status(201).json(row);
  } catch (err) {
    await deleteObjectsQuietly([storageKey]);
    throw err;
  }
});

// Only types that can't run script open in the browser (images, PDFs); anything else — HTML, SVG,
// unknown — is served as a download, and every response is sandboxed, so an uploaded file can never
// execute on the API's origin.
const INLINE_TYPES = /^(image\/(png|jpe?g|gif|webp|avif|bmp)|application\/pdf)$/i;

filesRouter.get("/files/:id", async (req, res) => {
  const file = await prisma.storedFile.findUniqueOrThrow({ where: { id: req.params.id } });
  const body = await getObject(file.storageKey);
  if (!body) throw new HttpError(404, "File not found");
  const disposition = INLINE_TYPES.test(file.mimeType) ? "inline" : "attachment";
  res.set({
    "Content-Type": file.mimeType,
    "Content-Length": String(file.size),
    "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=31536000, immutable", // a file id's content never changes
  });
  try {
    await pipelineAsync(body, res);
  } catch {
    res.destroy(); // the client went away, or storage failed halfway: nothing more can be sent
  }
});

// Any signed-in user can open a file by its id (ids are random and only reach people who can see the
// assignment or submission that references them). Only whoever uploaded it — or an admin — may delete it.
// Idempotent: deleting a file that is already gone is fine (the frontend frees files best-effort).
// The row goes first, then the object; if the object can't be deleted that is only logged (files:cleanup finds it).
filesRouter.delete("/files/:id", async (req, res) => {
  const p = principalOf(req);
  const file = await prisma.storedFile.findUnique({ where: { id: req.params.id }, select: { storageKey: true, uploadedByUserId: true } });
  if (file && !p.admin && file.uploadedByUserId !== p.userId) throw new HttpError(403, "Only whoever uploaded a file can delete it");
  // A file that a submission, an assignment or a snapshot (its Figma document) points at is in use and stays.
  const inUse = file && (await prisma.storedFile.count({
    where: { id: req.params.id, OR: [{ submissionAttachments: { some: {} } }, { assignmentAttachments: { some: {} } }, { snapshotDocuments: { some: {} } }] },
  }));
  if (inUse) throw new HttpError(409, "This file is attached to a submission, an assignment or a snapshot, so it cannot be deleted");
  await prisma.storedFile.deleteMany({ where: { id: req.params.id } });
  if (file) await deleteObjectsQuietly([file.storageKey]);
  res.status(204).end();
});
