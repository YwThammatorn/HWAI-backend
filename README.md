# HWAI-backend
[KMITL Project] AI Agent Web Application Backend Section

Express 5 + Prisma 7 + PostgreSQL API สำหรับ [HWAI-frontend](../HWAI-frontend).
ตอนนี้รองรับ:
- หน้า **admin** (`/admin/users`, `/admin/courses`, `/admin/curriculum`)
- หน้า **นักศึกษา** ทั้งหมด (`/student/...`) และหน้า**สร้าง/แก้ไขงาน**ของอาจารย์ — รวมถึงรายชื่อนักศึกษาในวิชา, หมวดคะแนน,
  งาน + rubric, งานที่ส่ง + คะแนน, ทีม และไฟล์แนบ
- หน้า **Collaborators** (ผู้ร่วมสอน: TA / co-teacher) และหน้า **CLO** ของอาจารย์

ที่ยังอยู่ใน localStorage ของ frontend (ทั้งหมดถูกซ่อนด้วย `featureFlags.ts` อยู่): การแบ่งงานตรวจ (grading assignments),
ประกาศ, แผนรายสัปดาห์, สื่อการสอน — จะทำ backend ให้ตอนเปิดใช้

## Setup

```bash
npm install
cp .env.example .env          # แก้ DATABASE_URL ถ้าไม่ได้ใช้ docker-compose
docker compose up -d          # PostgreSQL 17 ที่ localhost:5432 (user/pass/db = hwai)
npx prisma migrate deploy     # สร้างตาราง
npm run db:seed               # ข้อมูลตัวอย่าง (ชุดเดียวกับ public/mock-data ของ frontend)
npm run dev                   # http://localhost:4000
```

ไม่มี Docker? ใช้ Postgres ในเครื่องแทนได้ด้วย `npx prisma dev` (Prisma Postgres local) แล้วเอา URL ที่ได้ไปใส่ `DATABASE_URL`

### ต่อกับ frontend

ใน `HWAI-frontend/.env.local`:

```
NEXT_PUBLIC_API_URL=http://localhost:4000
```

แล้ว `npm run dev` ฝั่ง frontend ใหม่ ถ้าไม่ตั้งค่านี้ frontend จะใช้ localStorage เหมือนเดิม (Playwright tests ใช้โหมดนี้)
response ใต้ `/api` ถูกบีบอัด (gzip / brotli) เมื่อ client ส่ง `Accept-Encoding` (ไม่ส่ง = JSON ธรรมดา) — ไม่มีผลกับรูปแบบข้อมูล
frontend ต้องรันที่ origin ที่อยู่ใน `CORS_ORIGIN` (ค่าเริ่มต้น `http://localhost:3000`, ใส่หลายค่าคั่นด้วย `,`)

เข้าระบบได้สองทาง: ปุ่ม **Sign in with Google** (บัญชี @kmitl.ac.th ที่มีอยู่ในระบบ) หรือ — ถ้าเปิด `DEMO_LOGIN=true` —
ปุ่ม **Demo sign-in** (Admin / Teacher = ผศ.ดร. สมศักดิ์ `somsak.c@kmitl.ac.th`, Student = `69070101`)

## การเข้าสู่ระบบและสิทธิ์

- **Session** — cookie `hwai_session` (HttpOnly, SameSite=Lax, Secure ตอน production) เก็บ token สุ่ม ฐานข้อมูลเก็บแค่ SHA-256
  ของ token (ตาราง `sessions`) ทุก endpoint ต้องเข้าสู่ระบบ (ไม่งั้น 401) ยกเว้น `/api/health` และ `/api/auth/*`
  และ request ที่แก้ข้อมูลต้องมาจาก origin ใน `CORS_ORIGIN` (กัน CSRF)
- **ใครเป็นใคร** — ทุกคนที่เข้าระบบเป็นแถวเดียวใน `users` (อีเมล, คำนำหน้า, ชื่อ, `status`) แล้วเป็นอะไรดูจากแถวย่อย:
  `admins` → admin, `teachers` → อาจารย์, `students` → นักศึกษา (คนเดียวเป็นได้หลายอย่าง แต่อาจารย์เป็นนักศึกษาไม่ได้)
  `users.status` = เข้าระบบได้หรือไม่ (มีผลกับทุกบทบาทของคนนั้น) — ปิด (inactive) หรือลบไปแล้ว session ใช้ไม่ได้ทันที (session ผูกกับ user ลบ user แล้ว session หายตาม)
  ไม่มีการสมัครเอง — บัญชีต้องมีอยู่ก่อน (admin เพิ่ม)
- **Google sign-in** — `POST /api/auth/google { credential }` รับ ID token จากปุ่ม Sign in with Google ของหน้า login แล้วตรวจเองทั้งหมด:
  ลายเซ็นและวันหมดอายุของ Google, `aud` = `GOOGLE_CLIENT_ID`, `email_verified`, `hd = kmitl.ac.th` และอีเมลลงท้าย @kmitl.ac.th
  จากนั้นอีเมลต้องเป็นบัญชีที่ active อยู่แล้ว (session 7 วัน) — เปิดเมื่อตั้ง `GOOGLE_CLIENT_ID`;
  OAuth client ต้องมี origin ของ frontend ใน *Authorized JavaScript origins* (ตอนนี้ `http://localhost:3000`)
- **ขึ้นจริง** — ใช้ HTTPS + `NODE_ENV=production` (cookie เป็น Secure และปิด demo sign-in) และให้ frontend กับ API อยู่ site เดียวกัน
  (เช่น `hwai.example.com` กับ `api.hwai.example.com`) ไม่งั้น browser ไม่ส่ง cookie (SameSite=Lax)
- **Demo sign-in** — `POST /api/auth/demo-login { email }` เข้าเป็นบัญชีที่มีอยู่จริงโดยไม่ต้องยืนยันตัวตน
  *ข้ามแค่การยืนยันตัวตน สิทธิ์เท่าบัญชีนั้นทุกอย่าง* — เปิดเมื่อ `DEMO_LOGIN=true` เท่านั้น, ปิดเสมอเมื่อ `NODE_ENV=production`,
  ใช้ได้เฉพาะอีเมลใน `DEMO_ACCOUNTS`, session อยู่ 8 ชม., log ทุกครั้งที่ใช้ และ session เดโมใช้ไม่ได้ทันทีที่ปิด `DEMO_LOGIN`
  (frontend แสดงแถบ "Demo mode" ตลอดที่เข้าแบบนี้)
- **Demo admin** — `admins.demo = true` เป็น admin เฉพาะตอนเปิด demo sign-in (seed ให้ `somsak.c` เป็นแบบนี้)
  — เพิ่ม admin จริงด้วยการเพิ่มแถวใน `admins` (`user_id` ของ user คนนั้น, `demo = false`) · อาจารย์เป็นนักศึกษาไม่ได้ จะดูหน้านักศึกษาให้ login เป็นนักศึกษา
- **เพิ่ม / ลบอาจารย์และนักศึกษา** — `id` ที่ API ใช้คือ `users.id`; เพิ่มด้วยอีเมลที่เป็น user อยู่แล้ว (เช่น admin) = user เดิมได้บทบาทเพิ่ม
  (ชื่อ/สถานะของ user เดิมไม่เปลี่ยน; เป็นอยู่แล้ว หรืออาจารย์↔นักศึกษา = 409) · ลบ = เอาบทบาทนั้นออก (รายวิชาที่ assign / roster งานที่ส่ง ทีม
  และ section role ที่ต้องเป็นบทบาทนั้นหายตาม) แล้วถ้าไม่เหลือบทบาทไหนก็ลบ user ด้วย

| ใคร | ทำอะไรได้ |
|---|---|
| admin | ทุกอย่าง |
| ทุกคนที่เข้าสู่ระบบ | อ่านรายวิชา, หลักสูตร, รายชื่ออาจารย์; อัปโหลด / เปิดไฟล์; ลบไฟล์ที่ตัวเองอัปโหลด |
| อาจารย์ของวิชา (section role `teacher` ที่ admin assign) / co-teacher | ทุกอย่างในวิชานั้น |
| TA (`section_roles`) | ตรวจงาน, เลือกโหมดตรวจ, Calibration — สิทธิ์มาจาก role อย่างเดียว: ไม่มีสิทธิ์จัดการรายชื่อ + ผู้ร่วมสอน (`canManageRoster`), ตั้งค่าวิชา / งาน / rubric / หมวดคะแนน / CLO (`canEditSettings`) และประกาศคะแนน (`canPublishScores`) · ถ้าอาจารย์มอบงานให้ TA คนนั้นตรวจในวิชา (grading assignment) TA ตรวจ / แก้คะแนนได้เฉพาะงานที่ได้รับมอบ (403 กับงานอื่น) ถ้าไม่มี record = ตรวจได้ทุกงานเหมือนเดิม (อ่านข้อมูลยังเห็นทั้งวิชา) |
| อาจารย์ (ทุกคน) | ใช้คลัง rubric; เห็นรายชื่อนักศึกษาทั้งหมด (ไว้เพิ่มเข้าวิชา / เลือก TA) |
| นักศึกษา | อ่านข้อมูลวิชาที่ลงทะเบียน (รายชื่อเพื่อน, งาน, rubric, ทีม, CLO); ส่ง / ส่งซ้ำงานของตัวเอง หรือของเพื่อนร่วมทีมในงานกลุ่ม — ผู้ส่ง, ชื่อ, เวลา, คะแนน, สถานะ เซิร์ฟเวอร์กำหนดเอง ส่งซ้ำได้แค่ไฟล์/ลิงก์ และส่งซ้ำงานที่ตรวจแล้วไม่ได้; ตั้งทีมที่ตัวเองอยู่ / ออกจากทีม; เห็นข้อมูลนักศึกษาของตัวเองเท่านั้น |

นักศึกษาเห็นงานที่ส่งของตัวเองและเพื่อนร่วมทีม — คะแนนและ feedback ถูกซ่อนจนกว่าอาจารย์จะประกาศ (`gradingFinalized`) —
และหลังประกาศจะเห็นคะแนนของคนอื่นแบบไม่ระบุตัวตน (ไว้คำนวณ min / ค่าเฉลี่ย / max ของห้อง)

## Scripts

| Script | |
|---|---|
| `npm run dev` | รัน server แบบ watch |
| `npm run build` / `npm start` | compile เป็น `dist/` แล้วรัน |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run db:migrate` | สร้าง migration ใหม่หลังแก้ `prisma/schema.prisma` |
| `npm run db:deploy` | apply migrations |
| `npm run db:seed` | seed ข้อมูลตัวอย่าง (รันซ้ำได้ — upsert ตาม id) |
| `npm run db:studio` | เปิด Prisma Studio |

## ลองเล่น API

- **Swagger UI** — http://localhost:4000/docs กดที่ endpoint → *Try it out* → *Execute* ยิงจริงได้เลย (spec ดิบอยู่ที่ `/openapi.json` เอาไป import เข้า Postman/Insomnia ได้)
  เรียก `POST /auth/demo-login` ก่อน (เช่น `{ "email": "somsak.c@kmitl.ac.th" }`) แล้ว cookie จะติดไปกับทุก request
- **Prisma Studio** — `npm run db:studio` ดู/แก้ข้อมูลในตารางตรง ๆ แบบ spreadsheet

request body ใน Swagger สร้างจาก zod schema ตัวเดียวกับที่ route ใช้ validate (`src/openapi.ts`) เลยตรงกับของจริงเสมอ

## API

Base path `/api`. Error ทุกตัวตอบเป็น `{ "error": "..." }` — 400 validation, 401 ยังไม่ได้เข้าสู่ระบบ, 403 ไม่มีสิทธิ์, 404 not found, 409 ข้อมูลซ้ำ (unique)
Response shape ตรงกับ type ใน `HWAI-frontend/src/lib/*.ts` (field ที่ไม่มีค่าจะไม่ถูกส่งมา แทนที่จะเป็น `null`)
ทุก `POST` ที่สร้างข้อมูลรับ `id` จาก client ได้ (frontend สร้าง id เองเพื่อทำ optimistic update) และ `PATCH` ส่ง `null` เพื่อล้างค่า field ที่ optional

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/health` | | `{ ok: true }` |
| GET | `/curriculum-versions` | | `CurriculumVersion[]` |
| POST | `/curriculum-versions` | `CurriculumVersion` (ไม่มี id ก็ได้) | `CurriculumVersion` |
| PATCH | `/curriculum-versions/:id` | partial | `CurriculumVersion` |
| DELETE | `/curriculum-versions/:id` | — ลบ course templates ด้วย | 204 |
| GET | `/course-templates` | ทั้งหมดทุกหลักสูตร | `CourseTemplate[]` |
| GET | `/curriculum-versions/:id/course-templates` | | `CourseTemplate[]` |
| POST | `/curriculum-versions/:id/course-templates` | `{ code, name, description? }` | `CourseTemplate` |
| PATCH | `/course-templates/:id` | partial | `CourseTemplate` |
| DELETE | `/course-templates/:id` | | 204 |
| GET | `/courses` | | `Course[]` |
| GET | `/courses/:id` | | `Course` |
| GET | `/courses/:id/teachers` | | `ManagedTeacher[]` |
| POST | `/courses` | `Course` (ไม่มี id/createdAt/updatedAt) | `Course` |
| PATCH | `/courses/:id` | partial | `Course` |
| DELETE | `/courses/:id` | — ยกเลิกการ assign อาจารย์ด้วย | 204 |
| GET | `/managed-teachers` | | `ManagedTeacher[]` |
| POST | `/managed-teachers` | `{ title?, name, email, role }` | `ManagedTeacher` |
| POST | `/managed-teachers/import` | array ของด้านบน (ซ้ำตัวเดียว = reject ทั้งชุด) | `ManagedTeacher[]` |
| PATCH | `/managed-teachers/:id` | partial (รวม `status`, `courseIds`) | `ManagedTeacher` |
| PATCH | `/managed-teachers/:id/status` | `{ status: "active" \| "inactive" }` | 204 |
| DELETE | `/managed-teachers/:id` | | 204 |
| POST | `/managed-teachers/:id/courses/:courseId` | — (เรียกซ้ำได้) | 204 |
| DELETE | `/managed-teachers/:id/courses/:courseId` | | 204 |
| GET | `/cohort-students` | | `CohortStudent[]` |
| POST | `/cohort-students` | array ของ `CohortStudent` (ซ้ำตัวเดียว = reject ทั้งชุด) | `CohortStudent[]` |
| PATCH | `/cohort-students` | `{ ids, data }` แก้หลายคนพร้อมกัน เช่น ปิดใช้งานทั้งรุ่น (ไม่เจอคนใด = ไม่แก้เลย, 404) | `CohortStudent[]` |
| PATCH | `/cohort-students/:id` | partial | `CohortStudent` |
| DELETE | `/cohort-students/:id` | ลบถาวร: ออกจากทุกรายวิชา + **งานที่ส่งและคะแนนทั้งหมด** + ไฟล์ที่อัปโหลดในงานนั้น (ยกเว้นไฟล์ที่เพื่อนร่วมทีมยังใช้) — ถ้าจะเก็บไว้ให้ปิดใช้งาน (`status: inactive`) แทน | 204 |

### เนื้อหารายวิชา (หน้านักศึกษา + หน้าสร้างงาน)

ทุก resource มี `GET` แบบ "ทั้งหมด" (provider ของ frontend โหลดทีเดียว) และแบบรายวิชา/รายงาน — รายละเอียดครบ + ตัวอย่างที่ยิงได้จริงอยู่ใน Swagger (`/docs`)

| Resource | ทั้งหมด | ของรายวิชา / งาน | สร้าง | แก้ / ลบ |
|---|---|---|---|---|
| รายชื่อนักศึกษาในวิชา | `GET /students` | `GET /courses/:courseId/students` | `POST /courses/:courseId/students` (array → `{ enrolled, rejected }`) | `PATCH`/`DELETE /students/:id` |
| หมวดคะแนน | `GET /grading-categories` | `GET /courses/:courseId/grading-categories` | `POST` ที่เดียวกัน | `PATCH`/`DELETE /grading-categories/:id` |
| งาน | `GET /assignments` | `GET /courses/:courseId/assignments` | `POST` ที่เดียวกัน | `GET`/`PATCH`/`DELETE /assignments/:id` |
| rubric | `GET /rubrics` | `GET /assignments/:id/rubrics` | `POST` ที่เดียวกัน | `PATCH`/`DELETE /rubrics/:id` · `GET /rubrics/:id/versions` (staff: ทุกเวอร์ชัน `[{ id, versionNo, current, createdAt, createdBy, criteria }]` เก่า -> ใหม่) |
| งานที่ส่ง | `GET /submissions` | `GET /assignments/:id/submissions` | `POST` ที่เดียวกัน (1 ครั้ง/คน/งาน, ซ้ำ = 409) | `PATCH /submissions/:id` |
| ทีม | `GET /student-groups` | `GET /assignments/:id/groups` | `POST` ที่เดียวกัน (ไม่เกิน `maxGroupSize`) | `PATCH`/`DELETE /student-groups/:id` |
| ผู้ร่วมสอน (section roles) | `GET /section-roles` | `GET /courses/:courseId/roles` | `POST` ที่เดียวกัน (`accountId` = id นักศึกษาสำหรับ TA / id อาจารย์สำหรับ co-teacher, 1 role ต่อคนต่อวิชา) | `DELETE /section-roles/:id` |
| CLO | `GET /clos` | `GET /courses/:courseId/clos` | `POST` ที่เดียวกัน | `PATCH`/`DELETE /clos/:id` |
| คลัง rubric | `GET /rubric-library` | `GET /rubric-library?courseTemplateId=` (วิชานั้น + ที่ใช้ได้ทุกวิชา) | `POST /rubric-library` | `PATCH` (เปลี่ยนชื่อ) / `DELETE /rubric-library/:id` |
| การมอบงานให้ TA ตรวจ | `GET /grading-assignments` | `GET /courses/:courseId/grading-assignments` | `POST /courses/:courseId/grading-assignments` `{ taAccountId, scope: { type: "assignments", assignmentIds } }` (1 record ต่อ TA ต่อวิชา ซ้ำ = 409; `taAccountId` ต้องเป็น TA ของวิชา และงานต้องเป็นของวิชานั้น ไม่งั้น 400) | `PATCH`/`DELETE /grading-assignments/:id` · `DELETE /courses/:courseId/grading-assignments?taAccountId=` (เอางานคืนในวิชา) · `DELETE /grading-assignments?taAccountId=` (ทุกวิชาที่ผู้เรียกมี `canEditSettings`) |
| ประวัติคะแนน | — | `GET /submissions/:id/score-history` (staff ของวิชา; เก่า -> ใหม่) | — | — |
| audit log | `GET /audit-logs?courseId=&entityType=&entityId=&action=&actorUserId=&before=&limit=` (admin ทั้งหมด; ผู้สอน / co-teacher เฉพาะวิชาตัวเอง; ใหม่ -> เก่า) | — | — | — |
| Calibration | `GET /calibration-runs` | `GET /calibration-runs?assignmentId=` | `PUT /calibration-runs/:id` (สร้างหรือแทนที่ทั้ง run) | `DELETE /calibration-runs/:id` |

field เกี่ยวกับ AI: งานมี `gradingMode` (`"ai"`/`"manual"` — อาจารย์เลือกตอนเริ่มตรวจ), งานที่ส่งมี `aiCriterionScores` (คะแนนรายเกณฑ์ที่ AI ให้ — เก็บเป็นแถวใน `criterion_scores` ดู "ข้อมูลเป็นตาราง" ด้านล่าง) คู่กับ `aiEvidence` (เหตุผลรายเกณฑ์พร้อมจุดที่ AI ดูในงาน — `refs[].frameId` ต้องเป็น frame ของ snapshot ของงานนั้น ไม่งั้น 400 `{ criterionId: { reason ≤ 2,000 ตัวอักษร, refs: [{ frameId, label?, box?: { x, y, w, h } เป็นสัดส่วน 0..1 }] } }` — แทน `aiCriterionReasons` เดิม migration แปลงข้อความเดิมเป็น `reason` กับ `refs: []`; ไม่มี `aiCriterionReasons` ใน API แล้ว; ล้าง `aiCriterionScores` เป็น null แล้ว `aiEvidence` ถูกล้างตาม ส่งซ้ำ (resubmission) ล้างทั้งคู่),
เกณฑ์ของ rubric แต่ละข้อมี `cloIds` (CLO ที่เกณฑ์นั้นวัด — แถวใน `criterion_clos`); rubric มี `versionNo` / `version` (เลขเวอร์ชันของ criteria ที่ใช้อยู่ — สองชื่อค่าเดียวกัน) และ `currentVersionId`; งานที่ส่งมี `rubricVersionId` (เวอร์ชันที่ใช้ตรวจ; ไม่มี = ยังไม่มีคะแนนรายเกณฑ์)

งานมีกำหนดส่งเป็น **เวลา** `dueAt` (ISO, ถึงนาที — เก็บเป็น `due_at timestamptz`) พร้อม `dueDate` (`YYYY-MM-DD` ตามเวลาไทยของ `dueAt` ไว้ช่วงเปลี่ยนผ่าน) ส่งมาได้ทั้งสองแบบ `dueAt` มาก่อน; ส่งมาแค่ `dueDate` = สิ้นวันนั้น (23:59:59 เวลาไทย) ข้อมูลเดิมที่เป็นวันที่ถูกแปลงแบบนี้ ลบกำหนดส่ง (`null`) แล้ว `latePolicy` ถูกล้างตาม

งานยังมี `latePolicy` (ส่งช้าได้ถึงเมื่อไหร่ หักคะแนนแบบไหน — `{ closeAt, closeDate, mode: none|perDay|tiers|flat, unit: percent|points, amount?, cap?, tiers? }` เวลาปิดรับเก็บที่ `late_close_at timestamptz` ส่งได้ทั้ง `closeAt` (ถึงนาที) และ `closeDate` (สิ้นวันนั้นเวลาไทย) `closeAt` มาก่อน;
ตรวจรูปแบบตามที่ frontend ตรวจ: เวลาปิดรับต้องหลัง `dueAt`, percent ไม่เกิน 100 ฯลฯ ไม่งั้น 400; เก็บเฉพาะ field ที่ mode ใช้ tiers เรียงแล้ว;
ส่ง `null` = ไม่มี; เป็นการตั้งค่ารายวิชา ต้องมี `canEditSettings`) — backend แค่เก็บไว้ การหักคะแนน frontend คำนวณเอง (`finalScoreOf`)
และยังไม่บังคับช่วงเวลาส่งงาน/เริ่มตรวจฝั่ง server · `rubricRestartedAt` (เวลาที่ rubric ถูกแก้ระหว่างตรวจจนคะแนนถูกล้าง) — frontend ตั้งและล้างเอง
(หลัง AI ตรวจงานที่รออยู่ใหม่) staff คนไหนก็แก้ได้ (เช่น TA ที่สั่ง AI ตรวจใหม่)

rubric มี `sourceRubricId` (rubric ที่คัดลอกมา — FK, ลบต้นทางแล้วกลายเป็น null) · งานที่ส่งมี `late: true` เมื่อส่งหลัง `dueAt` (คำนวณตอนส่งออก ไม่ได้เก็บ;
งานสอบ / ไม่มีกำหนดส่งไม่นับ) — นักศึกษาไม่เห็น `aiCriterionScores` / `aiEvidence` เลย (ประกาศผลแล้วก็ไม่เห็น) และส่งเองไม่ได้ (403) · **ไม่มี AI offset แล้ว** — `aiOffsets` (rubric), `aiOffsetsUsed` (งานที่ส่ง), `appliedAt` / `appliedOffsets` (calibration run) ถูกตัดทั้งระบบ (migration `20261120100000_drop_ai_offsets`); ถ้า client เก่ายังส่งมาจะรับไว้แต่เมิน ไม่อยู่ในคำตอบ (ไม่ใช่ 400) · `snapshot` (สำเนาของไฟล์ Figma ที่ลิงก์ไว้ ณ เวลาส่ง: **JSON ของไฟล์ Figma** ไม่ใช่รูป `{ takenAt, sourceUrl?, figmaFileKey?, figmaVersion?, document, frames: [{ id, name, width?, height? }] }` — `document` เป็น `/api/files/<id>` ของไฟล์ JSON (`application/json`) ที่อัปโหลดผ่าน `POST /files` ก่อน (ส่งเป็น id เปล่าก็ได้) ไม่ใช่ไฟล์ในระบบ / ไม่ใช่ JSON → 400; `frames[].id` คือ node id ของ Figma (เช่น `"12:34"`) ถ้า client เก่าส่ง `frames[].image` มาจะถูกเมิน; เก็บเป็น `submission_snapshots` (ชี้ไฟล์ JSON ใน bucket ผ่าน `files`) + `snapshot_frames`; ไฟล์ที่เป็น document ของ snapshot ลบไม่ได้ → 409) เป็นของ submission: regrade ไม่ล้าง, resubmission ล้าง; staff เขียนได้ (ผ่าน POST/PATCH), นักศึกษาเขียนไม่ได้ (403) นักศึกษาอ่านของตัวเองกับเพื่อนร่วมทีมได้ แต่ของคนอื่น (ที่เห็นได้หลังประกาศผล) ไม่มี · **งานต่อไป:** ให้ server ดึงไฟล์ Figma เองตอนส่ง — ตอนนี้ยังไม่ทำ ฟิลด์ยังว่างจนกว่า staff / frontend mock จะเขียน รูปแบบที่คาดไว้: ตั้ง `FIGMA_TOKEN` (personal access token) ใน `.env`; ตอนนักศึกษาส่งงานที่มีลิงก์ Figma ดึง key จาก URL (`/file/<key>/…` หรือ `/design/<key>/…`) แล้วเรียก `GET https://api.figma.com/v1/files/<key>` (header `X-Figma-Token`); เอา response ทั้งก้อนเก็บลง bucket เป็นไฟล์ `application/json` ผ่านตาราง `files` (`document_file_id`); `figma_file_key` = key, `figma_version` = `version` (หรือ `lastModified`) ที่ Figma ตอบ, `source_url` = ลิงก์ที่นักศึกษาส่ง, `taken_at` = เวลาที่ดึง; `snapshot_frames` สร้างจาก node ชนิด `FRAME` ระดับบนของแต่ละ page (`document.children[].children[]` ที่ `type == "FRAME"`): `frame_key` = `id` (เช่น `"12:34"`), `name`, `width` / `height` จาก `absoluteBoundingBox`; ส่งซ้ำ = ล้าง snapshot แล้วดึงใหม่ (ไฟล์ JSON เดิมไม่ถูกลบทันที กลายเป็นไฟล์ที่ไม่มีอะไรอ้างอิง ให้ `npm run files:cleanup` รายงาน / ลบเมื่อสั่ง) ถ้า Figma ตอบผิดพลาด (ไม่มีสิทธิ์ / rate limit) ให้งานยังส่งได้โดยไม่มี snapshot · calibration run ยังเก็บ sample / `teacherLevels` / `blind` / `sawAi` ตามเดิม · คะแนนรวมของงาน (`instructorScore` / `aiScore`) server คำนวณจากผลรวม `criterionScores` / `aiCriterionScores` เสมอเมื่อมีคะแนนรายเกณฑ์ (ค่าที่ client ส่งมาถูกเมิน; ไม่มีคะแนนรายเกณฑ์ เช่น งานสอบ = รับคะแนนรวมที่ส่งมา; ค่ารายเกณฑ์ต้องเป็นตัวเลข ≥ 0) · `externalUseConsent` เลิกใช้แล้ว (รับไว้แต่เมิน ไม่อยู่ใน response) · ผล Calibration มี `blind` / `sawAi` (ไม่มี = ไม่ blind)

ลบงาน → rubric, งานที่ส่ง และทีมของงานนั้นถูกลบตาม และไฟล์ที่แนบกับงาน / งานที่ส่ง / snapshot ของงานนั้น ถ้าไม่มีอะไรอื่นอ้างอิงอยู่แล้ว (ทั้งแถวใน `files` และ object ใน bucket; ลบวิชาก็ทำแบบเดียวกัน) · ลบรายวิชา → เนื้อหาทั้งหมดของรายวิชาถูกลบตาม · ลบหมวดคะแนน → งานยังอยู่แค่ไม่มีหมวด

**1 section = 1 สาขา** (CE / CECS / CEI) — กติกาเดียวกับ `HWAI-frontend/src/lib/sectionProgram.ts`: สาขาของ section คือสาขาของหลักสูตรที่วิชานั้นสังกัด
ถ้าวิชาไม่ผูกหลักสูตร ใช้สาขาของนักศึกษาคนแรกในรายชื่อที่ยังไม่ถอน (ถ้ายังไม่มีใคร คนแรกในชุดที่ส่งมาจะเป็นตัวกำหนด)
`POST /courses/:courseId/students` เพิ่มเฉพาะคนที่**มีบัญชีนักศึกษาอยู่แล้ว**และสาขาตรง แล้วตอบ `201 { enrolled, rejected }` — คนที่ไม่ถูกเพิ่ม
อยู่ใน `rejected` พร้อม `reason`: `"not_in_system"` (ไม่มีบัญชี) หรือ `"wrong_program"` (มี `program`, `sectionProgram`); ถ้าไม่มีใครเพิ่มได้เลยตอบ `422 { error, rejected }`
รายชื่อในวิชาเก็บแค่ว่าใครอยู่วิชาไหน — ชื่อและอีเมลอ่านจากบัญชีนักศึกษา (แก้ชื่อที่บัญชีแล้วทุกวิชาเปลี่ยนตาม; ลบบัญชีแล้วหายจากทุกวิชา)
รายชื่อในวิชาเรียงตามรหัสนักศึกษา (ไม่มีเลขลำดับ) · สถานะมีแค่ `enrolled` / `withdrawn` (ไม่มีค่า = enrolled; คนที่เพิ่มกลางเทอมก็เป็น enrolled — `"added-midterm"` = 400)

### ข้อมูลเป็นตาราง (ไม่ใช่ JSON) — สัญญา API ยังเป็นรูปเดิม

ตามความเห็นอาจารย์ที่ปรึกษาเรื่อง ER: คะแนนรายเกณฑ์ ผล AI เกณฑ์ใน rubric ไฟล์แนบ และ snapshot เคยเป็น jsonb จึงถามไม่ได้ว่า AI กับอาจารย์ให้คะแนนตรงกันแค่ไหนรายเกณฑ์
หรือนักศึกษากี่ % ผ่าน CLO แต่ละข้อ ตอนนี้เก็บเป็นตาราง แล้วประกอบเป็น JSON รูปเดิมตอนตอบ (`rubric.criteria` ยังเป็น array, `criterionScores` / `aiCriterionScores` /
`criterionComments` ยังเป็น record, `attachments` ยังเป็น array) — frontend ไม่ต้องแก้ ฟิลด์ใหม่ที่เพิ่มเป็น optional

| เรื่อง | ตาราง | หมายเหตุ |
|---|---|---|
| rubric เป็นเวอร์ชัน | `rubric_versions`, `rubric_criteria`, `rubric_levels`, `criterion_clos` | `rubrics.current_version_id` ชี้เวอร์ชันที่ใช้; id ของเกณฑ์ที่ frontend ใช้คือ `criterion_key` (unique ภายในเวอร์ชัน, เท่ากันข้ามเวอร์ชัน) |
| คะแนนรายเกณฑ์ | `criterion_scores` (ต่อ งาน × เกณฑ์ × `source` ai/instructor: `score`, `level_index`, `comment` ของอาจารย์ / `reason` ของ AI), `ai_evidence_refs` (จุดที่ AI ดู: frame + box) | `submissions.rubric_version_id` = เวอร์ชันที่ใช้ตรวจ; `instructor_score` / `ai_score` ยังเป็นคอลัมน์ที่ server คำนวณ (ผลรวมแถว; งานสอบ / ไม่มี rubric มีแต่คะแนนรวม) |
| ประวัติคะแนน | `score_changes` (append-only) | ทุกการเปลี่ยนคะแนนรายเกณฑ์และคะแนนรวม: ใคร, เก่า -> ใหม่ (คะแนน + ระดับ), เหตุผล, เมื่อไหร่ — เขียนใน transaction เดียวกับการเปลี่ยน |
| audit log | `audit_logs` (append-only) | เหตุการณ์สำคัญ: ประกาศ / ยกเลิกประกาศ, สร้าง / แก้ / ลบ rubric (เวอร์ชันใหม่), เปลี่ยนกำหนดส่ง / นโยบายส่งช้า, เพิ่ม / ลบ section role, มอบ / ถอนงานให้ TA, ลบงาน / วิชา / นักศึกษา / ครู, นำเข้ารายชื่อ — `before` / `after` เป็น jsonb เพราะเป็นภาพข้อมูลขณะนั้น |
| ไฟล์แนบ | `submission_attachments`, `assignment_attachments` | อัปโหลด = `file_id` (FK `files`, ไฟล์ที่ถูกใช้ลบไม่ได้ → 409) ลิงก์ = `url` อย่างใดอย่างหนึ่ง; `client_id` = id เดิมของ frontend |
| snapshot | `submission_snapshots` (`document_file_id` → `files`, `figma_file_key`, `figma_version`, `taken_at`, `source_url`), `snapshot_frames` (`frame_key` = Figma node id, `name`, `position`, `width`, `height`) | JSON ของไฟล์ Figma เก็บใน bucket (ไม่ใช่ jsonb) frame ไม่มีรูป; `width` / `height` ใช้แปลง box 0..1 ของ `ai_evidence_refs` กลับเป็นพิกัด |
| Calibration | `calibration_teacher_levels` | ระดับที่อาจารย์ให้ต่อ sample ต่อเกณฑ์ (`rubric_library_entries.criteria` ยังเป็น JSONB โดยตั้งใจ: เป็นแม่แบบที่ copy ไปสร้าง rubric ใหม่ ไม่มีอะไรอ้างอิงและไม่ถูก query รายเกณฑ์) |

กติกาของ rubric เวอร์ชัน: **เวอร์ชันที่มีงานตรวจแล้วอ้างอยู่ (มีคะแนนรายเกณฑ์ หรือ status ไม่ใช่ not_graded) ห้ามแก้** — `PATCH /rubrics/:id` ที่เปลี่ยนเกณฑ์ (ชื่อ / คำอธิบาย / คะแนนเต็ม / น้ำหนัก / ระดับ /
`cloIds`) จะสร้างเวอร์ชันใหม่แล้วชี้ไปที่นั่น งานที่ตรวจแล้วอยู่เวอร์ชันเดิม; ถ้ายังไม่มีใครตรวจ แก้เวอร์ชันปัจจุบันตรงๆ (เกณฑ์ที่ key เดิมคงแถวเดิม); เปลี่ยนแค่ชื่อ rubric ไม่สร้างเวอร์ชัน; ส่ง criteria
เหมือนเดิมไม่ทำอะไร; ลบ rubric ที่มีงานตรวจแล้ว → 409. เมื่อ staff ให้คะแนนรายเกณฑ์ใหม่ งานย้ายไปเวอร์ชันปัจจุบัน (คะแนนอื่นพกตาม key ส่วนที่เกณฑ์หายไปถูกตัด และ `score_changes` บันทึกเป็น `rubric_restart`).
**ให้คะแนนรายเกณฑ์ต้องใช้ key ของเกณฑ์ที่มีใน rubric ของงาน** (rubric ที่เก่าสุดของงาน, เวอร์ชันปัจจุบัน) ไม่งั้น 400 `Unknown criterion`; งานที่ไม่มี rubric (งานสอบ ฯลฯ) ส่งได้แค่คะแนนรวม.
ระดับ (`level_index`, 0 = ดีสุด) server คำนวณจากคะแนน = ระดับที่คะแนนใกล้ที่สุดตามสูตรเดียวกับ frontend (`max × (n−1−i)/(n−1)` ปัดเศษ); `rubric_levels.points` เก็บคะแนนของระดับ.

ประวัติ: `GET /submissions/:id/score-history` (staff ของวิชา) → `[{ id, criterionId (key; null = คะแนนรวม), criterionName, source, changedBy: {id,name}, oldScore, newScore, oldLevel, newLevel, reason, changedAt }]`;
`source` = `ai` · `instructor` · `csv_import` (staff สร้างงานที่ส่งพร้อมคะแนน) · `resubmission_reset` (นักศึกษาส่งซ้ำ คะแนนถูกล้าง) · `rubric_restart` · `late_penalty` (ค่าใน enum ที่ยังไม่มีจุดเขียน: การหักคะแนนส่งช้า frontend คำนวณเองเพื่อแสดงผล ไม่ได้เก็บที่ backend). การล้างคะแนนผ่าน `PATCH /submissions/:id` บันทึกเป็น `instructor` / `ai` ตามปกติ ยกเว้นตอนที่ `assignment.rubricRestartedAt` ถูกตั้งอยู่ — บันทึกเป็น `rubric_restart`.

#### ดูผลวิเคราะห์: view และ query ตัวอย่าง

CLO หนึ่งข้อมี `pass_threshold` (0..1, ค่าเริ่มต้น 0.6; `passThreshold` ใน `/clos`): นักศึกษาผ่าน CLO เมื่อคะแนนของอาจารย์ในเกณฑ์ที่ผูกกับ CLO นั้นถึงสัดส่วนนี้ของคะแนนเต็มเกณฑ์เหล่านั้น (นับเฉพาะงานที่ status = graded)

```sql
-- AI กับอาจารย์ให้ระดับตรงกันกี่ % ต่อเกณฑ์ (รวมเวอร์ชันของ rubric ตาม criterion_key)
SELECT assignment_id, criterion_key, criterion_name, pairs, exact_level_matches, exact_level_match_rate, mean_abs_diff_points, mean_abs_diff_levels
FROM v_criterion_agreement WHERE course_id = '<courseId>' ORDER BY exact_level_match_rate;

-- % นักศึกษาที่ผ่านแต่ละ CLO (ต่องาน) และทั้งวิชา
SELECT clo_code, assignment_id, students, passed, pass_pct FROM v_clo_attainment WHERE course_id = '<courseId>' ORDER BY clo_code;
SELECT clo_code, students, passed, pass_pct FROM v_clo_attainment_course WHERE course_id = '<courseId>' ORDER BY clo_code;

-- ใครแก้คะแนนงานนี้ จากอะไรเป็นอะไร (เหมือน GET /submissions/:id/score-history)
SELECT c.changed_at, u.name AS changed_by, c.criterion_key, c.source, c.old_score, c.new_score, c.old_level, c.new_level
FROM score_changes c LEFT JOIN users u ON u.id = c.changed_by_user_id WHERE c.submission_id = '<submissionId>' ORDER BY c.changed_at;

-- งานที่ตรวจด้วย rubric เวอร์ชันเก่า (ก่อนที่ rubric จะถูกแก้)
SELECT s.id, v.version_no, r.name FROM submissions s JOIN rubric_versions v ON v.id = s.rubric_version_id JOIN rubrics r ON r.id = v.rubric_id
WHERE v.id <> r.current_version_id;
```

### ไฟล์

ตัวไฟล์เก็บใน **S3-compatible storage** — ใช้ **SeaweedFS** (S3 API ที่พอร์ต 8333) แต่โค้ดใช้แค่ S3 API มาตรฐานผ่าน `@aws-sdk/client-s3` ไม่ผูกกับเจ้าไหน (Garage, AWS S3 ฯลฯ ก็ใช้ได้)
ส่วนตาราง `files` ใน PostgreSQL เก็บชื่อ ชนิด ขนาด คนอัปโหลด (`uploaded_by_user_id` → `users.id`, ผู้ใช้ถูกลบแล้วเป็น null) และ `storage_key`
(`files/<id>`) ของ object — ไฟล์ **วิ่งผ่าน backend เสมอ** bucket เป็น private ไม่เปิดให้เบราว์เซอร์เข้าตรง ไม่เกิน 10 MB ต่อไฟล์ (สตรีมไป storage ไม่บัฟเฟอร์ทั้งไฟล์,
เกินตอบ 413) ไฟล์แนบที่ `source: "upload"` เก็บ id ของไฟล์ไว้ใน `ref`

ตั้งค่าใน `.env` (ดู `.env.example`): `S3_ENDPOINT` (`http://localhost:8333` สำหรับ SeaweedFS), `S3_REGION` (ค่าเริ่มต้น `us-east-1`), `S3_ACCESS_KEY`, `S3_SECRET_KEY`,
`S3_BUCKET` (เช่น `hwai-files`) — ใช้ path-style addressing; ตอน start server ถ้ายังไม่มี bucket จะสร้างให้เองแบบ private (ถ้า storage ยังไม่พร้อม
server ยัง start ได้ แต่อัปโหลด/ดาวน์โหลดตอบ 503 จนกว่าจะต่อได้)

รัน SeaweedFS:
- Docker: `cp seaweedfs-s3.example.json seaweedfs-s3.json` แล้วใส่ access key / secret ของตัวเองในไฟล์นั้น (ไฟล์นี้ไม่ขึ้น git) จากนั้น `docker compose up -d seaweedfs`
  — ใช้ key/secret ชุดเดียวกันเป็น `S3_ACCESS_KEY` / `S3_SECRET_KEY` ใน `.env`
- Windows (ไม่มี Docker): ดาวน์โหลด `weed.exe` จาก GitHub release ของ SeaweedFS (seaweedfs/seaweedfs) ตรวจ checksum แล้วทำ `s3.json` แบบเดียวกับ `seaweedfs-s3.example.json`
  (เก็บนอก repo) แล้วรัน `weed.exe server -dir=<โฟลเดอร์เก็บข้อมูล> -ip=127.0.0.1 -ip.bind=127.0.0.1 -s3 -s3.port=8333 -s3.config=<path ของ s3.json>`
  — ปิดด้วย Ctrl+C เมื่อเลิกใช้ ข้อมูลอยู่ในโฟลเดอร์ `-dir` ต้องมีที่ว่างพอให้ SeaweedFS จองพื้นที่ (ถ้าเพิ่มไฟล์ไม่ได้และ log ขึ้น "Not enough data nodes" แปลว่า
  volume เต็ม)
- ตัวอื่น: ชี้ `S3_ENDPOINT` ไปที่ storage ที่ใช้ได้กับ path-style (`http://host:port/<bucket>/<key>`) ได้เลย

ลำดับ deploy เมื่อย้ายจากไฟล์ใน PostgreSQL (migration 20261119100000 และ 20261119110000 — หยุด API ก่อน โค้ดเก่ารันบน schema ใหม่ไม่ได้):
1. `npx prisma migrate deploy` — migration แรกเพิ่ม `storage_key` (ยังเป็น null ได้) ทำให้ `data` เป็น null ได้ และเปลี่ยน `uploaded_by` (อีเมล) เป็น
   `uploaded_by_user_id` (หา user จากอีเมลแบบไม่สนตัวพิมพ์ ถ้าไม่เจอเป็น null) ถ้ามีไฟล์ใน `files` อยู่ `migrate deploy` ครั้งนี้จะ**หยุดที่ migration ตัวถัดไป
   (`20261119110000_files_drop_data`) ด้วย error** "N file(s) are not in object storage yet" — เป็นเรื่องปกติ ทำขั้น 2 ต่อ (DB ที่ไม่มีไฟล์เลยผ่านทั้งสองตัวในรอบเดียว)
2. `npm run files:to-s3` — อ่าน `files.data` อัปโหลดเข้า bucket แล้วตั้ง `storage_key` (รันซ้ำได้ ข้ามแถวที่ย้ายแล้ว; ไฟล์ที่ย้ายไม่สำเร็จรายงานไว้และ exit 1) ก่อนรันขั้นนี้ไฟล์เก่าเปิดไม่ได้
3. `npx prisma migrate resolve --rolled-back 20261119110000_files_drop_data` (ถ้าขั้น 1 หยุดไว้) แล้ว `npx prisma migrate deploy` อีกครั้ง — migration ตัวสุดท้ายเช็คว่าทุกแถวมี
   `storage_key` (ไม่งั้น error เหมือนเดิม ไม่ลบอะไร) แล้วลบคอลัมน์ `data` และตั้ง `storage_key` เป็น NOT NULL
4. start API ใหม่

ตรวจความสอดคล้อง: `npm run files:cleanup` รายงาน object ที่ไม่มีแถวใน `files`, แถวที่ไม่มี object (แถวที่ยังมีไฟล์แนบ / frame ชี้อยู่จะไม่ถูกลบ แค่รายงาน) และไฟล์ที่ไม่มี attachment / frame ชี้เลย (`--delete-unattached` ร่วมกับ `--delete` ถึงจะลบกลุ่มนี้ เพราะ frontend อาจเก็บ id ไฟล์ที่ฐานนี้ไม่รู้จัก) (ไม่ลบอะไร) ใส่ `--delete` ถึงจะลบ,
`--min-age=<นาที>` (ค่าเริ่มต้น 60) ข้าม object ที่เพิ่งอัปโหลด เพราะอัปโหลด object ก่อนแล้วค่อยเพิ่มแถว

ลบไฟล์: ลบแถวก่อนแล้วลบ object (ลบ object ไม่สำเร็จ = log ไว้ ไม่ตอบ error; `files:cleanup` หาเจอภายหลัง) — การลบนักศึกษา
(`DELETE /cohort-students/:id`) ลบ object ของไฟล์ที่เขาส่งตามไปด้วย อัปโหลดสำเร็จที่ storage แต่เพิ่มแถวไม่สำเร็จ = ลบ object ทิ้ง

| Method | Path | |
|---|---|---|
| POST | `/files` | body = ตัวไฟล์, `Content-Type` = ชนิดไฟล์, `X-File-Name` = ชื่อไฟล์ (URI-encoded) → `{ id, name, mimeType, size }` |
| GET | `/files/:id` | รูป (ยกเว้น SVG) และ PDF เปิดในเบราว์เซอร์ ที่เหลือบังคับดาวน์โหลด และทุกไฟล์ส่งพร้อม `Content-Security-Policy: sandbox` เพื่อไม่ให้ไฟล์ที่อัปโหลดรันสคริปต์ได้ |
| DELETE | `/files/:id` | เฉพาะคนที่อัปโหลด (ดูจาก user id) หรือ admin — เรียกซ้ำได้ |

## โครงสร้าง

```
prisma/
  schema.prisma        data model (ดูตารางด้านล่าง)
  migrations/
  seed.ts, seed-data/  ข้อมูลตัวอย่าง
src/
  index.ts             entry point
  app.ts               express app + middleware
  lib/                 prisma client, error handling, serializers (DB row → frontend shape)
  routes/              หนึ่งไฟล์ต่อ domain
```

## ตารางในฐานข้อมูล

ชื่อตาราง/คอลัมน์/enum ใน PostgreSQL เป็น snake_case ทั้งหมด (ในโค้ด Prisma เป็น camelCase แล้ว map ด้วย `@map`) —
ชื่อ path ของ API ยังตามชื่อฝั่ง frontend เพื่อไม่ให้ contract เปลี่ยน

| ตาราง | Prisma model | API | คืออะไร |
|---|---|---|---|
| `curriculum_versions` | `CurriculumVersion` | `/curriculum-versions` | หลักสูตร |
| `course_templates` | `CourseTemplate` | `/course-templates` | รายวิชาในหลักสูตร |
| `courses` | `Course` | `/courses` | รายวิชาที่เปิดสอน (section) — `code` ที่ API ส่งคือรหัสของ course template (section ไม่เก็บเอง แก้ที่ template แล้วทุก section เปลี่ยนตาม) |
| `users` | `User` | (`id`, `title`, `name`, `email`, `status` ของอาจารย์ / นักศึกษา) | ทุกคนที่เข้าระบบ — อีเมลไม่ซ้ำและเป็นตัวเล็ก, ชื่อห้ามว่าง (CHECK) |
| `teachers` | `Teacher` | `/managed-teachers` | อาจารย์ — `user_id` (PK, FK ไป `users`); วิชาที่สอน (`courseIds`) คือ section role `teacher` ของคนนั้น |
| `students` | `Student` | `/cohort-students` | นักศึกษา — `user_id` (PK, FK ไป `users`) + `student_id` (ที่ roster / งานที่ส่ง / ทีม ชี้มา), `program`, หลักสูตร |
| `enrollments` | `Enrollment` | `/students`, `/courses/:courseId/students` | นักศึกษาในแต่ละรายวิชา (roster) — `student_id` เป็น FK ไป `students.student_id` (แก้รหัส/ลบบัญชีแล้วตามไปด้วย), เรียงตามรหัสนักศึกษา |
| `grading_categories` | `GradingCategory` | `/grading-categories` | หมวดคะแนน |
| `assignments` | `Assignment` | `/assignments` | งาน |
| `rubrics` | `Rubric` | `/rubrics` | เกณฑ์ให้คะแนน — criteria อยู่ใน `rubric_versions` → `rubric_criteria` → `rubric_levels` / `criterion_clos` (ดู "ข้อมูลเป็นตาราง") |
| `rubric_versions`, `rubric_criteria`, `rubric_levels`, `criterion_clos` | — (`Rubric.criteria`, `version`) | `/rubrics`, `/assignments/:id/rubrics` | เวอร์ชันของ rubric, เกณฑ์ (1 แถวต่อเกณฑ์ต่อเวอร์ชัน), ระดับ, CLO ที่เกณฑ์วัด |
| `criterion_scores`, `ai_evidence_refs` | — (`criterionScores`, `aiCriterionScores`, `criterionComments`, `aiEvidence` ของ Submission) | `/submissions` | คะแนนรายเกณฑ์ของอาจารย์ / AI และจุดที่ AI ดู |
| `score_changes` | — | `/submissions/:id/score-history` | ประวัติการแก้คะแนน (append-only) |
| `audit_logs` | — | `/audit-logs` | บันทึกเหตุการณ์สำคัญ (append-only) |
| `submission_attachments`, `assignment_attachments` | (`attachments`) | `/submissions`, `/assignments` | ไฟล์แนบ / ลิงก์ของงานที่ส่งและโจทย์ |
| `submission_snapshots`, `snapshot_frames` | (`snapshot`) | `/submissions` | สำเนา (JSON ของไฟล์ Figma ใน bucket + รายการ frame) ของลิงก์งานออกแบบ ณ เวลาส่ง |
| `calibration_teacher_levels` | (`teacherLevels` ของ CalibrationRun) | `/calibration-runs` | ระดับที่อาจารย์ให้ต่อ sample ต่อเกณฑ์ |
| `submissions` | `Submission` | `/submissions` | งานที่นักศึกษาส่ง + คะแนน — `student_id` เป็น FK ไป `students.student_id` (แก้รหัสแล้วตามไป, ลบบัญชีแล้วงานหายด้วย) |
| `student_groups` | `StudentGroup` | `/student-groups` | ทีมของงานกลุ่ม |
| `student_group_members` | `StudentGroupMember` | (`memberStudentIds` ของทีม) | สมาชิกทีม 1 แถวต่อคน (API ส่ง `memberStudentIds` เรียงตามรหัส) — 1 คนอยู่ได้ทีมเดียวต่องาน (ชน = 409), FK ไปทีม (`group_id` + `assignment_id`) และไป `students.student_id`; PATCH `memberStudentIds` แทนที่สมาชิกทั้งชุด |
| `files` | `StoredFile` | `/files` | ไฟล์ที่อัปโหลด (ตัวไฟล์อยู่ใน S3-compatible storage) |
| `grading_assignments` + `grading_assignment_items` | `GradingAssignment` | `/grading-assignments`, `/courses/:courseId/grading-assignments` | งานที่ TA ตรวจในวิชา — 1 แถวต่อ TA ต่อวิชา + รายการงาน (ลบวิชา / ผู้ใช้ / งานแล้วหายตาม; ลบ role TA แล้ว API ลบ record ของเขาในวิชานั้นด้วย) |
| `section_roles` | `SectionRole` | `/section-roles`, `/managed-teachers/:id/courses/:courseId` | staff ของรายวิชา 1 แถวต่อคนต่อวิชา (`user_id` = `accountId`): `teacher` = อาจารย์ของวิชา (admin assign ผ่าน managed-teachers — API `/section-roles` ไม่แสดงและไม่ให้แก้), `co-teacher` ต้องเป็นอาจารย์, `ta` ต้องเป็นนักศึกษา (API ตรวจ) |
| `clos` | `Clo` | `/clos` | ผลลัพธ์การเรียนรู้ของรายวิชา (CLO) — `pass_threshold` ใช้หา % ผ่าน CLO |
| `rubric_library_entries` | `RubricLibraryEntry` | `/rubric-library` | คลัง rubric ต่อวิชา — ลบวิชา (course template) แล้วหายตาม, งานต้นทางเป็นแค่ที่มา |
| `calibration_runs` | `CalibrationRun` | `/calibration-runs` | ผล Calibration ของ AI ต่องาน — ลบงานแล้วหายตาม |
| `admins` | `Admin` | — | admin — `user_id` (PK, FK ไป `users`); `demo = true` = admin เฉพาะตอนเปิด demo sign-in |
| `sessions` | `Session` | `/auth/*` | session ที่เข้าสู่ระบบอยู่ (id = SHA-256 ของ token ใน cookie) ของ `user_id` |

**กติกาที่ฐานข้อมูลบังคับเอง** (ชนแล้วตอบ 409 / 400 พร้อมข้อความอ่านเข้าใจ):
- ไม่ซ้ำ: หลักสูตรต่อ (สาขา, ปีที่เริ่มใช้) · รหัสวิชาในหลักสูตรเดียวกัน (ไม่สนตัวพิมพ์ — index บน `lower(code)` ที่สร้างใน SQL ของ migration)
  · section ที่ยังไม่ archive ต่อ (วิชา, ปีการศึกษา, ภาค, เลข section) — unarchive แล้วชนก็ 409
- CHECK: น้ำหนักหมวดคะแนน > 0 และ ≤ 100 · คะแนนเต็มงาน > 0 · ขนาดทีม 2–20 · หลักสูตรสิ้นสุดไม่ก่อนเริ่ม · คะแนนไม่ติดลบ
  · อีเมลของ students / teachers / admins เป็นตัวเล็ก (API แปลงให้ก่อนบันทึก)
- `students.program` เป็น enum `program` (CE / CECS / CEI — API รับตัวเล็ก/มีช่องว่างได้แล้วแปลงให้)
- เวลาทุกคอลัมน์เป็น `timestamptz` ยกเว้น `assignments.due_date` (วันที่อย่างเดียว)
- `rubricIds` ของงานไม่ได้เก็บ — คำนวณจาก rubric ของงานนั้นเรียงตามเวลาที่สร้าง (PATCH ส่งมาได้แต่ไม่มีผล)

`courses.term` เก็บเป็น `'1'` / `'2'` / `'3'` (ไม่มีภาคฤดูร้อน — API รับ `1 | 2 | 3`, `"summer"` = 400) ·
นักศึกษารุ่นเก่าในข้อมูลตัวอย่าง [21] (รหัส 6499xxxx / 6599xxxx — รุ่น 64–65 ที่จบไปแล้ว รุ่น 66–69 ยังเรียนอยู่) ถูก seed เป็นบัญชี inactive เพราะงานที่ส่งต้องมีเจ้าของ —
ฐานข้อมูลที่ seed ไว้ก่อนหน้านี้ให้รัน `npm run db:seed` ก่อน `migrate deploy` (ไม่งั้น migration `20261106100000_submissions_student_fk` จะหยุด)

`enrollments.student_id`, `submissions.student_id`, `student_group_members.student_id` เก็บ**รหัสนักศึกษา** (เช่น `69070101`) ตรงกับที่ frontend ใช้
และเป็น FK ไป `students.student_id` ทั้งหมด (แก้รหัสแล้วตามไป, ลบบัญชีแล้วหายตาม) — ชื่อและอีเมลที่ API ส่งใน roster และงานที่ส่ง (`studentName`, `email`)
อ่านจากบัญชีนักศึกษา ไม่ได้เก็บซ้ำ (2NF); POST / PATCH ที่ยังส่งสองค่านี้มารับไว้แต่ไม่ใช้

## ยังไม่ได้ทำ

- ไฟล์ที่อัปโหลด ใครที่เข้าสู่ระบบแล้วและรู้ id ก็เปิดได้ (id สุ่ม และจะรู้ได้จากงาน / งานที่ส่งที่ตัวเองเห็นเท่านั้น) — ยังไม่ได้ผูกสิทธิ์อ่านกับงานที่อ้างถึง
- การแบ่งงานตรวจ (grading assignments) ยังอยู่ใน localStorage ของ frontend (หน้าถูกซ่อนอยู่) — ตอนลบ TA การล้างข้อมูลส่วนนี้ยังทำฝั่ง client
- AI ตรวจงาน / AI Rubric Assistant ยังเป็นของจำลองในฝั่ง frontend
- ไฟล์ที่ไม่มีใครอ้างถึงแล้ว (เช่น ไฟล์ในงานที่ส่งของงานที่ถูกลบ) ยังไม่ถูกเก็บกวาดอัตโนมัติ
