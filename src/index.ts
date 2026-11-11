import "dotenv/config";
import { createApp } from "./app.js";
import { describeError, ensureBucket } from "./lib/storage.js";

const port = Number(process.env.PORT ?? 4000);

createApp().listen(port, () => {
  console.log(`HWAI backend listening on http://localhost:${port}`);
  // The private bucket is created when it doesn't exist yet. If storage isn't reachable the API still starts;
  // uploads and downloads try again on use.
  ensureBucket().catch((err) => console.error("[storage] file storage is not ready:", describeError(err)));
});
