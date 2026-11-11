// One-off move of the files stored in PostgreSQL (files.data) to S3-compatible object storage: step 2 of 3 — see
// prisma/migrations/20261119100000_files_storage_key/migration.sql for the deploy order.
//
//   npm run files:to-s3
//
// Copies each file that has no storage_key yet to the bucket (key "files/<id>") and then sets storage_key. Safe to run
// again: rows that already have a key are skipped, and a file that fails is reported and left for the next run.
import "dotenv/config";
import { Prisma } from "../generated/prisma/client.js";
import { prisma } from "../lib/prisma.js";
import { describeError, ensureBucket, putObject, storageKeyOf } from "../lib/storage.js";

const BATCH = 20;

async function main() {
  const hasData = await prisma.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'files' AND column_name = 'data'`;
  if (Number(hasData[0].n) === 0) {
    console.log("files.data is already gone — every file is in object storage. Nothing to do.");
    return;
  }
  await ensureBucket();

  let moved = 0;
  const failed = new Map<string, string>();
  for (;;) {
    const rows = await prisma.$queryRaw<{ id: string; mime_type: string; data: Uint8Array | null }[]>`
      SELECT id, mime_type, data FROM files
      WHERE storage_key IS NULL AND id <> ALL(${Prisma.sql`${[...failed.keys()]}::text[]`})
      ORDER BY created_at, id LIMIT ${BATCH}`;
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        if (!row.data) throw new Error("the row has neither a storage_key nor data");
        const key = storageKeyOf(row.id);
        await putObject(key, Buffer.from(row.data), row.mime_type);
        await prisma.$executeRaw`UPDATE files SET storage_key = ${key} WHERE id = ${row.id} AND storage_key IS NULL`;
        moved++;
      } catch (err) {
        failed.set(row.id, describeError(err));
        console.error(`could not move ${row.id}: ${failed.get(row.id)}`);
      }
    }
  }
  const [{ n: total }] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM files`;
  console.log(`moved ${moved} file(s) to object storage; ${failed.size} failed; ${total} file row(s) in all`);
  if (failed.size > 0) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(describeError(err));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
