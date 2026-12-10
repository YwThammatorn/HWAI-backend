// Smoke test for POST /api/rubric-ai/suggest without a database, a bucket or an API key: the real route on a small Express
// app, a fake signed-in teacher, fake stored files, and both AIs (Gemini and Claude) replaced by one mock server on :4999.
// Run: npm run test:rubric-ai
import http from "node:http";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";

process.env.ANTHROPIC_BASE_URL = "http://localhost:4999";
process.env.ANTHROPIC_API_KEY = "mock-key-not-real";
process.env.GEMINI_BASE_URL = "http://localhost:4999";
process.env.GEMINI_API_KEY = "mock-key-not-real";
delete process.env.GEMINI_MODEL; // the default
delete process.env.RUBRIC_AI_MODEL;
process.env.DATABASE_URL ??= "postgres://unused:unused@localhost:1/unused"; // lib/prisma.ts wants one; nothing connects

const seen: { path: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
let mode: "ok" | "auth" | "refusal" | "ratelimit" | "overloaded" | "garbage" | "korean" | "korean-always" = "ok";
const answer = {
  criteria: [
    { name: "ความถูกต้องของฟังก์ชัน", description: "คืนค่าถูกต้อง", points: 50, levels: ["a1", "a2", "a3", "a4"] },
    { name: "Unit test", description: "มี test", points: 30, levels: ["b1", "b2", "b3"] }, // one level short
    { name: "ความอ่านง่าย", description: "อ่านง่าย", points: 30, levels: ["c1", "c2", "c3", "c4", "c5"] }, // one too many; points add up to 110
  ],
  note: "อิงจากไฟล์โจทย์",
};

function reply(res: http.ServerResponse, status: number, json: unknown) {
  res.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
  res.end(JSON.stringify(json));
}

const mock = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const path = req.url ?? "";
    seen.push({ path, headers: req.headers, body });
    if (path.includes(":generateContent")) {
      // Gemini
      if (mode === "auth") return reply(res, 403, { error: { code: 403, message: "API key not valid", status: "PERMISSION_DENIED" } });
      if (mode === "ratelimit") return reply(res, 429, { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } });
      if (mode === "overloaded") return reply(res, 503, { error: { code: 503, message: "high demand", status: "UNAVAILABLE" } });
      if (mode === "refusal") return reply(res, 200, { candidates: [{ finishReason: "SAFETY", content: { role: "model", parts: [] } }] });
      const asked = JSON.stringify(body.contents?.[0]?.parts?.at(-1)?.text ?? "");
      const slip = mode === "korean-always" || (mode === "korean" && !asked.includes("write in Thai only"));
      const text = mode === "garbage" ? "not json" : JSON.stringify(slip ? { ...answer, criteria: [{ ...answer.criteria[0], name: "การ 구현 ฟังก์ชัน" }, ...answer.criteria.slice(1)] } : answer);
      return reply(res, 200, { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text }] } }] });
    }
    // Anthropic
    if (mode === "auth") return reply(res, 401, { type: "error", error: { type: "authentication_error", message: "mock" } });
    if (mode === "ratelimit") return reply(res, 429, { type: "error", error: { type: "rate_limit_error", message: "mock" } });
    reply(res, 200, {
      id: "msg_mock", type: "message", role: "assistant", model: body.model,
      content: mode === "refusal" ? [] : [{ type: "text", text: mode === "garbage" ? "not json" : JSON.stringify(answer) }],
      stop_reason: mode === "refusal" ? "refusal" : "end_turn", stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
});
await new Promise<void>((r) => mock.listen(4999, r));

const express = (await import("express")).default;
const { createRubricAiRouter, fitPoints } = await import("../src/routes/rubric-ai.js");
const { errorHandler } = await import("../src/lib/http.js");

const PDF = Buffer.from("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n" + "x".repeat(200));
const PNG = Buffer.from("89504e470d0a1a0a" + "00".repeat(120), "hex");
const files: Record<string, { name: string; mimeType: string; size: number; storageKey: string; bytes: Buffer }> = {
  "f-pdf": { name: "spec.pdf", mimeType: "application/pdf", size: PDF.length, storageKey: "files/f-pdf", bytes: PDF },
  "f-png": { name: "mockup.png", mimeType: "image/png", size: PNG.length, storageKey: "files/f-png", bytes: PNG },
  "f-py": { name: "starter.py", mimeType: "application/octet-stream", size: 30, storageKey: "files/f-py", bytes: Buffer.from("def mean(xs):\n    pass  # TODO\n") },
  "f-docx": { name: "rubric-old.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 10, storageKey: "files/f-docx", bytes: Buffer.alloc(10) },
  "f-big": { name: "huge.pdf", mimeType: "application/pdf", size: 40 * 1024 * 1024, storageKey: "files/f-big", bytes: Buffer.alloc(0) },
};
const fileSource = {
  findFile: async (id: string) => files[id] ?? null,
  getObject: async (key: string) => { const f = Object.values(files).find((x) => x.storageKey === key); return f ? Readable.from([f.bytes]) : null; },
};

const app = express();
app.use(express.json());
app.use((req: any, _res: any, next: any) => {
  if (req.headers["x-test-as"] === "teacher") req.principal = { userId: "u1", email: "t@kmitl.ac.th", name: "T", demo: true, admin: false, teacher: { id: "t1", name: "T" }, student: null };
  next();
});
app.use("/api", createRubricAiRouter(fileSource));
app.use(errorHandler);
const server = app.listen(0);
const base = `http://localhost:${(server.address() as AddressInfo).port}/api/rubric-ai/suggest`;
const H = { "content-type": "application/json", "x-test-as": "teacher" };
const post = (body: unknown, headers: Record<string, string> = H) => fetch(base, { method: "POST", headers, body: JSON.stringify(body) });

let failures = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${what}`); if (!ok) failures++; };

const req = {
  brief: "Lab 3: เขียนฟังก์ชันหาค่าเฉลี่ยและมัธยฐาน พร้อม unit test",
  lang: "th",
  levelLabels: ["ดีเยี่ยม", "ดี", "พอใช้", "ต้องปรับปรุง"],
  totalPoints: 100,
  attachments: [
    { kind: "file", name: "spec.pdf", source: "upload", ref: "f-pdf" },
    { kind: "image", name: "mockup.png", source: "upload", ref: "f-png" },
    { kind: "file", name: "starter.py", source: "upload", ref: "f-py" },
    { kind: "file", name: "rubric-old.docx", source: "upload", ref: "f-docx" },
    { kind: "file", name: "huge.pdf", source: "upload", ref: "f-big" },
    { kind: "file", name: "gone.pdf", source: "upload", ref: "nope" },
    { kind: "link", name: "Figma", source: "url", ref: "https://figma.com/file/x" },
  ],
};

/** What every provider must get right, the same way. */
async function commonChecks(tag: string, expectProvider: string, expectModel: string) {
  mode = "ok";
  const r = await post(req);
  const out = await r.json();
  check(r.status === 200, `[${tag}] 200 OK (got ${r.status} ${JSON.stringify(out).slice(0, 160)})`);
  check(out.provider === expectProvider && out.model === expectModel, `[${tag}] provider ${out.provider}, model ${out.model}`);
  check(out.criteria?.length === 3, `[${tag}] 3 criteria`);
  check(out.criteria?.reduce((s: number, c: any) => s + c.points, 0) === 100, `[${tag}] points rescaled to exactly 100 (${out.criteria?.map((c: any) => c.points)})`);
  check(out.criteria?.every((c: any) => c.levels.length === 4 && c.levels.map((l: any) => l.label).join() === req.levelLabels.join()), `[${tag}] every criterion has exactly the 4 asked levels`);
  check(out.criteria?.[1].levels[3].description === "b3" && out.criteria?.[2].levels[3].description === "c4", `[${tag}] short level list padded, long one cut`);
  check(out.note === "อิงจากไฟล์โจทย์", `[${tag}] note passed through`);
  check(JSON.stringify(out.filesRead) === JSON.stringify(["spec.pdf", "mockup.png", "starter.py"]), `[${tag}] files read: ${out.filesRead}`);
  const skipped = Object.fromEntries((out.filesSkipped ?? []).map((s: any) => [s.name, s.reason]));
  check(skipped["rubric-old.docx"] === "unsupported_type" && skipped["huge.pdf"] === "too_large" && skipped["gone.pdf"] === "not_found", `[${tag}] skipped: ${JSON.stringify(skipped)}`);
  return seen.at(-1)!;
}

async function errorChecks(tag: string) {
  const small = { ...req, attachments: [] };
  mode = "auth";
  check((await post(small)).status === 503, `[${tag}] key rejected → 503`);
  mode = "ratelimit";
  check((await post(small)).status === 429, `[${tag}] rate limited → 429`);
  mode = "refusal";
  check((await post(small)).status === 422, `[${tag}] declined → 422`);
  mode = "garbage";
  check((await post(small)).status === 502, `[${tag}] unreadable answer → 502`);
  mode = "ok";
}

try {
  // ── Gemini (chosen automatically: GEMINI_API_KEY is set) ──
  delete process.env.AI_PROVIDER;
  {
    const sent = await commonChecks("gemini", "gemini", "gemini-3.5-flash");
    const parts = sent.body.contents[0].parts;
    check(sent.path.includes("/models/gemini-3.5-flash:generateContent"), `[gemini] called ${sent.path}`);
    check(sent.headers["x-goog-api-key"] === "mock-key-not-real", "[gemini] key sent in x-goog-api-key");
    check(sent.body.generationConfig?.responseMimeType === "application/json" && sent.body.generationConfig?.responseJsonSchema?.type === "object", "[gemini] JSON output with a schema");
    check(!("$schema" in (sent.body.generationConfig?.responseJsonSchema ?? {})), "[gemini] schema has no $schema marker");
    check(JSON.stringify(sent.body.systemInstruction ?? "").includes("AI grader"), "[gemini] system instruction set");
    check(parts.some((p: any) => p.inlineData?.mimeType === "application/pdf" && Buffer.from(p.inlineData.data, "base64").equals(PDF)), "[gemini] PDF sent inline, bytes intact");
    check(parts.some((p: any) => p.inlineData?.mimeType === "image/png"), "[gemini] image sent inline");
    check(parts.some((p: any) => typeof p.text === "string" && p.text.includes("def mean")), "[gemini] .py sent as text");
    const prompt = parts.at(-1).text as string;
    check(prompt.includes("https://figma.com/file/x") && prompt.includes("gone.pdf") && prompt.includes("Language: Thai"), "[gemini] links, unreadable files and language in the prompt");
    mode = "korean";
    const before = seen.length;
    const k = await (await post({ ...req, attachments: [] })).json();
    const asks = seen.slice(before);
    check(asks.length === 2 && k.criteria?.[0].name === "ความถูกต้องของฟังก์ชัน", `[gemini] a Korean word in a Thai draft → asked again, clean answer kept (${asks.length} calls, "${k.criteria?.[0].name}")`);
    check(JSON.stringify(asks[1]?.body).includes("non-Thai words (구현)") && JSON.stringify(asks[1]?.body).includes("การ 구현 ฟังก์ชัน"), "[gemini] the second ask names the word and quotes the phrase");
    mode = "korean-always";
    const k2 = await (await post({ ...req, attachments: [] })).json();
    check(k2.criteria?.[0].name === "การ ฟังก์ชัน", `[gemini] slips again → foreign word stripped, no third call ("${k2.criteria?.[0].name}")`);
    mode = "overloaded";
    check((await post({ ...req, attachments: [] })).status === 429, "[gemini] model overloaded (503) → 429 busy");
    await errorChecks("gemini");
  }

  // ── Claude (AI_PROVIDER=anthropic wins over a set GEMINI_API_KEY) ──
  process.env.AI_PROVIDER = "anthropic";
  {
    const sent = await commonChecks("claude", "anthropic", "claude-opus-5-5");
    const blocks = sent.body.messages[0].content;
    check(sent.path.startsWith("/v1/messages"), `[claude] called ${sent.path}`);
    check(sent.body.thinking?.type === "adaptive" && sent.body.output_config?.effort === "medium", "[claude] adaptive thinking, effort medium");
    check(sent.body.output_config?.format?.type === "json_schema", "[claude] structured output");
    check(sent.body.fallbacks === "default" && String(sent.headers["anthropic-beta"]).includes("server-side-fallback-2026-07-01"), "[claude] server-side fallbacks on");
    check(blocks.some((b: any) => b.type === "document" && b.source.media_type === "application/pdf" && Buffer.from(b.source.data, "base64").equals(PDF)), "[claude] PDF sent as a document block");
    check(blocks.some((b: any) => b.type === "image"), "[claude] image sent as an image block");
    check(blocks.some((b: any) => b.type === "document" && b.source.type === "text" && b.source.data.includes("def mean")), "[claude] .py sent as a text document");
    await errorChecks("claude");
  }

  // ── choosing ──
  process.env.AI_PROVIDER = "gemini";
  delete process.env.GEMINI_API_KEY;
  check((await post({ ...req, attachments: [] })).status === 503, "AI_PROVIDER=gemini without GEMINI_API_KEY → 503");
  process.env.AI_PROVIDER = "openai";
  check((await post({ ...req, attachments: [] })).status === 503, "unknown AI_PROVIDER → 503");
  delete process.env.AI_PROVIDER;
  const fallback = await (await post({ ...req, attachments: [] })).json();
  check(fallback.provider === "anthropic", `no AI_PROVIDER and no GEMINI_API_KEY → Claude (${fallback.provider})`);
  process.env.GEMINI_API_KEY = "mock-key-not-real";

  // ── shared ──
  check(JSON.stringify(fitPoints([1, 1, 1], 100)) === "[34,33,33]", `fitPoints([1,1,1],100) = ${JSON.stringify(fitPoints([1, 1, 1], 100))}`);
  { const f = fitPoints([40, 0, 60], 10); check(f.reduce((a: number, b: number) => a + b, 0) === 10 && f.every((p: number) => p > 0), `fitPoints with a 0: sums to 10, none left at 0 (${f})`); }
  check((await post({ ...req, brief: "" })).status === 400, "empty brief → 400");
  check((await post({ ...req, levelLabels: ["only one"] })).status === 400, "one level → 400");
  check((await post(req, { "content-type": "application/json" })).status === 401, "signed out → 401");
} finally {
  server.close();
  mock.close();
}
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
