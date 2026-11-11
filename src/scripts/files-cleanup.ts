// Finds the files that do not add up:
//   - objects in the bucket that no row in `files` points at (stray objects),
//   - rows in `files` whose object is missing (a row still attached to a submission / assignment / snapshot is only reported:
//     it cannot be deleted while something points at it),
//   - rows in `files` that nothing points at — no submission_attachments, assignment_attachments row or a snapshot's document row — and
//     that are older than --min-age (unattached files: an upload nobody used, or one whose submission was deleted).
// Only reports unless you add --delete, which removes the stray objects and the rows with no object (and the rows without
// an attachment too, but only with --delete-unattached: another part of the frontend may keep a file id of its own that this
// database does not know about, so deleting unattached files is a choice, never a default).
//
//   npm run files:cleanup                              report only
//   npm run files:cleanup -- --delete                  report, then delete stray objects and rows with no object
//   npm run files:cleanup -- --delete --delete-unattached   ... and the files nothing is attached to
//   npm run files:cleanup -- --min-age=120             ignore objects / files newer than 120 minutes (default 60: an upload
//                                                      writes the object a moment before its row, and is attached a moment after)
import "dotenv/config";
import { prisma } from "../lib/prisma.js";
import { deleteObjects, describeError, listObjects } from "../lib/storage.js";

async function main() {
  const args = process.argv.slice(2);
  const doDelete = args.includes("--delete");
  const deleteUnattached = args.includes("--delete-unattached");
  const minAgeArg = args.find((a) => a.startsWith("--min-age="));
  const minAgeMinutes = minAgeArg ? Number(minAgeArg.split("=")[1]) : 60;
  if (!Number.isFinite(minAgeMinutes) || minAgeMinutes < 0) throw new Error("--min-age must be a number of minutes");
  const cutoff = Date.now() - minAgeMinutes * 60_000;

  const objects = await listObjects();
  const rows = await prisma.storedFile.findMany({
    select: {
      id: true,
      name: true,
      storageKey: true,
      createdAt: true,
      _count: { select: { submissionAttachments: true, assignmentAttachments: true, snapshotDocuments: true } },
    },
  });
  const attached = (r: (typeof rows)[number]) => r._count.submissionAttachments + r._count.assignmentAttachments + r._count.snapshotDocuments > 0;
  const inStorage = new Set(objects.map((o) => o.key));
  const inDatabase = new Set(rows.map((r) => r.storageKey));

  const strayObjects = objects.filter((o) => !inDatabase.has(o.key) && o.lastModified.getTime() <= cutoff);
  const tooNew = objects.filter((o) => !inDatabase.has(o.key) && o.lastModified.getTime() > cutoff).length;
  const rowsWithoutObject = rows.filter((r) => !inStorage.has(r.storageKey));
  const deletableRowsWithoutObject = rowsWithoutObject.filter((r) => !attached(r));
  const attachedWithoutObject = rowsWithoutObject.filter(attached);
  const unattached = rows.filter((r) => !attached(r) && inStorage.has(r.storageKey) && r.createdAt.getTime() <= cutoff);

  console.log(`${objects.length} object(s) in the bucket, ${rows.length} row(s) in files`);
  console.log(`objects with no row: ${strayObjects.length}${tooNew ? ` (+ ${tooNew} newer than ${minAgeMinutes} min, left alone)` : ""}`);
  for (const o of strayObjects) console.log(`  ${o.key}  ${o.size} bytes  ${o.lastModified.toISOString()}`);
  console.log(`rows with no object: ${rowsWithoutObject.length}`);
  for (const r of deletableRowsWithoutObject) console.log(`  ${r.id}  ${r.name}  (${r.storageKey})`);
  for (const r of attachedWithoutObject) console.log(`  ${r.id}  ${r.name}  (${r.storageKey})  STILL ATTACHED - not deleted, restore the object`);
  console.log(`files nothing is attached to: ${unattached.length}`);
  for (const r of unattached) console.log(`  ${r.id}  ${r.name}  ${r.createdAt.toISOString()}`);

  if (strayObjects.length + deletableRowsWithoutObject.length + unattached.length === 0) {
    console.log(attachedWithoutObject.length > 0 ? "nothing to delete (some attached files have lost their object, see above)" : "all consistent");
    return;
  }
  if (!doDelete) {
    console.log("nothing deleted - run again with --delete to remove the stray objects and the rows with no object" + (unattached.length ? " (--delete-unattached for the unattached files too)" : ""));
    return;
  }
  const failed = await deleteObjects(strayObjects.map((o) => o.key));
  const gone = await prisma.storedFile.deleteMany({ where: { id: { in: deletableRowsWithoutObject.map((r) => r.id) } } });
  console.log(`deleted ${strayObjects.length - failed.length} object(s) and ${gone.count} row(s) with no object`);
  if (deleteUnattached && unattached.length > 0) {
    // the row first, then the object; a row that became attached in the meantime stays (its foreign key refuses the delete)
    let n = 0;
    for (const r of unattached) {
      try {
        await prisma.storedFile.delete({ where: { id: r.id } });
        const left = await deleteObjects([r.storageKey]);
        if (left.length > 0) failed.push(...left);
        n++;
      } catch (err) {
        console.error(`could not delete file ${r.id}: ${describeError(err)}`);
        process.exitCode = 1;
      }
    }
    console.log(`deleted ${n} unattached file(s)`);
  } else if (unattached.length > 0) {
    console.log(`${unattached.length} unattached file(s) kept (add --delete-unattached to remove them)`);
  }
  if (failed.length > 0) {
    console.error(`could not delete: ${failed.join(", ")}`);
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(describeError(err));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
