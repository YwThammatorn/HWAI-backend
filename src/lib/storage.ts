// Object storage for uploaded files: any S3-compatible service (SeaweedFS, Garage, AWS S3, MinIO, ...), standard S3 API only. Files go through the backend — the
// bucket is private and never exposed to the browser. The database row (table `files`) holds the name, type, size
// and the object's key; the bytes live here.
import type { Readable } from "node:stream";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutPublicAccessBlockCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { HttpError } from "./http.js";

/** Every object key starts with this (`files/<file id>`), so the bucket can hold other things too. */
export const KEY_PREFIX = "files/";
export const storageKeyOf = (fileId: string) => `${KEY_PREFIX}${fileId}`;

let client: S3Client | undefined;
let bucketReady: Promise<void> | undefined;

function config() {
  const { S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET } = process.env;
  if (!S3_ENDPOINT || !S3_ACCESS_KEY || !S3_SECRET_KEY || !S3_BUCKET) {
    throw new HttpError(503, "File storage is not configured (S3_ENDPOINT, S3_ACCESS_KEY, S3_SECRET_KEY, S3_BUCKET)");
  }
  return { endpoint: S3_ENDPOINT, region: S3_REGION || "us-east-1", accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY, bucket: S3_BUCKET };
}

function s3() {
  if (!client) {
    const c = config();
    client = new S3Client({
      endpoint: c.endpoint,
      region: c.region,
      credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
      forcePathStyle: true, // http://host:9000/<bucket>/<key>, understood by every S3-compatible store
      // The SDK now adds CRC32 checksums to every request by default; many S3-compatible stores (SeaweedFS, Garage, ...)
      // reject or choke on them. Only send / check checksums when an operation requires one.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

const bucket = () => config().bucket;

const isNotFound = (err: unknown) =>
  err instanceof S3ServiceException && (err.name === "NoSuchKey" || err.name === "NotFound" || err.name === "NoSuchBucket" || err.$metadata?.httpStatusCode === 404);

/**
 * Makes sure the bucket exists, creating it (private) when it doesn't. Called when the server starts and again, if
 * that failed, before the first use — so a storage service that comes up after the API still works.
 */
export function ensureBucket(): Promise<void> {
  if (!bucketReady) {
    bucketReady = (async () => {
      const Bucket = bucket();
      try {
        await s3().send(new HeadBucketCommand({ Bucket }));
        return;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      await s3().send(new CreateBucketCommand({ Bucket })); // private by default: no policy, no public ACL
      // On AWS S3 also block public access outright. Stores that do not implement this call are private by default anyway.
      await s3()
        .send(new PutPublicAccessBlockCommand({
          Bucket,
          PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
        }))
        .catch(() => undefined);
      console.log(`[storage] created private bucket "${Bucket}"`);
    })().catch((err) => {
      bucketReady = undefined; // try again next time
      throw err;
    });
  }
  return bucketReady;
}

/** What a caller of the API sees when the store can't be reached or refuses us: 503, the details only in the log. */
async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof HttpError) throw err; // e.g. 413 raised by the stream that is being uploaded
    console.error("[storage]", describeError(err));
    throw new HttpError(503, "File storage is unavailable");
  }
}

/** Stores `body` under `key`, streaming (multipart for big bodies — the whole file is never held in memory). */
export function putObject(key: string, body: Readable | Buffer, contentType: string): Promise<void> {
  return guard(async () => {
    await ensureBucket();
    const upload = new Upload({
      client: s3(),
      params: { Bucket: bucket(), Key: key, Body: body, ContentType: contentType },
      queueSize: 1,
      leavePartsOnError: false,
    });
    await upload.done();
  });
}

/** The object as a stream, or null when it doesn't exist. */
export function getObject(key: string): Promise<Readable | null> {
  return guard(async () => {
    await ensureBucket();
    try {
      const out = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
      return (out.Body as Readable | undefined) ?? null;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  });
}

/** Deletes an object. Deleting one that isn't there is fine. */
export function deleteObject(key: string): Promise<void> {
  return guard(async () => {
    await ensureBucket();
    await s3().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
  });
}

/** Deletes many objects (in batches of 1,000); failures are returned as the keys that did not go. */
export function deleteObjects(keys: string[]): Promise<string[]> {
  if (keys.length === 0) return Promise.resolve([]);
  return guard(async () => {
    await ensureBucket();
    const failed: string[] = [];
    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const out = await s3().send(new DeleteObjectsCommand({ Bucket: bucket(), Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }));
      for (const e of out.Errors ?? []) if (e.Key) failed.push(e.Key);
    }
    return failed;
  });
}

/** Best effort, for after a database change has already gone through: a failure is logged, never thrown. */
export async function deleteObjectsQuietly(keys: string[]): Promise<void> {
  try {
    const failed = await deleteObjects(keys);
    if (failed.length > 0) console.error(`[storage] could not delete ${failed.length} object(s): ${failed.join(", ")}`);
  } catch (err) {
    console.error(`[storage] could not delete ${keys.length} object(s): ${keys.join(", ")}`, err);
  }
}

export interface StoredObject { key: string; size: number; lastModified: Date }

/** Every object under the `files/` prefix. */
export function listObjects(): Promise<StoredObject[]> {
  return guard(async () => {
    await ensureBucket();
    const found: StoredObject[] = [];
    let token: string | undefined;
    do {
      const out = await s3().send(new ListObjectsV2Command({ Bucket: bucket(), Prefix: KEY_PREFIX, ContinuationToken: token }));
      for (const o of out.Contents ?? []) if (o.Key) found.push({ key: o.Key, size: o.Size ?? 0, lastModified: o.LastModified ?? new Date(0) });
      token = out.IsTruncated ? out.NextContinuationToken : undefined;
    } while (token);
    return found;
  });
}

/** Readable text for a storage error (a refused connection has an empty message and the reason in `code` / `errors`). */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { code?: string; errors?: { code?: string; address?: string; port?: number }[] };
  const inner = e.errors?.[0];
  return err.message || e.code || (inner ? `${inner.code ?? "error"} ${inner.address ?? ""}:${inner.port ?? ""}`.trim() : err.name);
}
