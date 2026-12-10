import express from "express";
import cors from "cors";
import compression from "compression";
import swaggerUi from "swagger-ui-express";
import { openapiSpec } from "./openapi.js";
import { errorHandler } from "./lib/http.js";
import { loadPrincipal, originGuard, requireSignIn } from "./lib/auth.js";
import { authRouter } from "./routes/auth.js";
import { curriculumRouter } from "./routes/curriculum.js";
import { coursesRouter } from "./routes/courses.js";
import { managedTeachersRouter } from "./routes/managed-teachers.js";
import { cohortStudentsRouter } from "./routes/cohort-students.js";
import { enrollmentsRouter } from "./routes/enrollments.js";
import { gradingCategoriesRouter } from "./routes/grading-categories.js";
import { assignmentsRouter } from "./routes/assignments.js";
import { rubricsRouter } from "./routes/rubrics.js";
import { studentGroupsRouter } from "./routes/student-groups.js";
import { courseStaffRouter } from "./routes/course-staff.js";
import { rubricToolsRouter } from "./routes/rubric-tools.js";
import { gradingAssignmentsRouter } from "./routes/grading-assignments.js";
import { auditLogsRouter } from "./routes/audit-logs.js";
import { filesRouter } from "./routes/files.js";
import { rubricAiRouter } from "./routes/rubric-ai.js";

export function createApp() {
  const app = express();

  const origins = (process.env.CORS_ORIGIN ?? "http://localhost:3000").split(",").map((o) => o.trim());
  app.set("trust proxy", process.env.TRUST_PROXY === "true"); // real client IPs in the demo sign-in log
  // credentials: the session cookie comes along on the frontend's cross-origin fetches.
  app.use(cors({ origin: origins, credentials: true }));
  // gzip for every response under /api (JSON lists are big and repetitive); a client that does not send Accept-Encoding gets plain JSON.
  // Uploaded files go out as they are: images and PDFs are not a compressible type, so the default filter leaves them alone.
  app.use("/api", compression());
  app.use("/api", originGuard(origins), loadPrincipal);

  // Open without signing in: health and the sign-in endpoints.
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use("/api", authRouter);

  // Everything else needs a session. Each route then checks what the caller may do (lib/access.ts).
  app.use("/api", requireSignIn);
  // Before express.json(): an upload's body is the raw file, whatever its Content-Type (even JSON).
  app.use("/api", filesRouter);
  app.use(express.json({ limit: "5mb" })); // CSV imports post whole arrays

  // API playground: Swagger UI at /docs, raw spec at /openapi.json
  app.get("/openapi.json", (_req, res) => {
    res.json(openapiSpec);
  });
  app.use("/docs", swaggerUi.serve, swaggerUi.setup(openapiSpec, { customSiteTitle: "HWAI API" }));
  app.get("/", (_req, res) => {
    res.redirect("/docs");
  });

  app.use("/api", curriculumRouter, coursesRouter, managedTeachersRouter, cohortStudentsRouter);
  app.use(
    "/api",
    enrollmentsRouter,
    gradingCategoriesRouter,
    assignmentsRouter,
    rubricsRouter,
    studentGroupsRouter,
    courseStaffRouter,
    rubricToolsRouter,
    rubricAiRouter,
    gradingAssignmentsRouter,
    auditLogsRouter,
  );

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });
  app.use(errorHandler);

  return app;
}
