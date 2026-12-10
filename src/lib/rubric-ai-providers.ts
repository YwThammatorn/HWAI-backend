// The AIs behind the AI Rubric Assistant (routes/rubric-ai.ts). Both get the same system prompt, the same attached files
// and the same JSON schema, and must answer with a Suggestion; their errors are turned into the same HTTP statuses:
//   503 not set up (no key / key rejected) · 429 busy · 422 declined or could not read the input · 502 anything else.
//
// .env:
//   AI_PROVIDER      "gemini" | "anthropic". Left out: gemini when GEMINI_API_KEY is set, otherwise anthropic.
//   GEMINI_API_KEY   Google AI Studio key (has a free tier).         GEMINI_MODEL     default gemini-3.5-flash
//   ANTHROPIC_API_KEY  Claude key (or `ant auth login`).              RUBRIC_AI_MODEL  default claude-opus-5-5
//   GEMINI_BASE_URL  only for tests (a mock server); Anthropic's equivalent is ANTHROPIC_BASE_URL, read by its SDK.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { ApiError as GeminiApiError, GoogleGenAI, type Part } from "@google/genai";
import * as zv4 from "zod/v4";
import { HttpError } from "./http.js";
import { SuggestionSchema, SYSTEM_PROMPT, userPrompt, type ReadResult, type SuggestRequest, type Suggestion } from "../routes/rubric-ai.js";

export interface RubricAiProvider {
  name: "gemini" | "anthropic";
  model: string;
  /** `fix`: one extra line for the prompt when the first answer has to be redone (e.g. it slipped into another language). */
  ask(req: SuggestRequest, read: ReadResult, fix?: string): Promise<Suggestion>;
}

export function pickProvider(): RubricAiProvider {
  const chosen = (process.env.AI_PROVIDER ?? "").trim().toLowerCase();
  if (chosen === "gemini") return gemini();
  if (chosen === "anthropic" || chosen === "claude") return claude();
  if (chosen !== "") throw new HttpError(503, `Unknown AI_PROVIDER "${chosen}" (use gemini or anthropic)`);
  return process.env.GEMINI_API_KEY ? gemini() : claude();
}

// ── Google Gemini ────────────────────────────────────────────────────────────

let geminiClient: { key: string; base: string; client: GoogleGenAI } | undefined;

function gemini(): RubricAiProvider {
  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash"; // 2.5-flash is closed to new keys (10/12/2569)
  return {
    name: "gemini",
    model,
    async ask(req, read, fix) {
      const key = process.env.GEMINI_API_KEY ?? "";
      if (!key) throw new HttpError(503, "The AI service is not set up (GEMINI_API_KEY is missing)");
      const base = process.env.GEMINI_BASE_URL ?? "";
      if (!geminiClient || geminiClient.key !== key || geminiClient.base !== base) {
        geminiClient = { key, base, client: new GoogleGenAI({ apiKey: key, ...(base && { httpOptions: { baseUrl: base } }) }) };
      }

      const parts: Part[] = [];
      for (const p of read.parts) {
        parts.push({ text: `Attached file: ${p.name}` });
        if (p.type === "pdf") parts.push({ inlineData: { mimeType: "application/pdf", data: p.base64 } });
        else if (p.type === "image") parts.push({ inlineData: { mimeType: p.mimeType, data: p.base64 } });
        else parts.push({ text: `<file name="${p.name}">\n${p.text}\n</file>` });
      }
      parts.push({ text: userPrompt(req, read, fix) });

      let response;
      try {
        response = await geminiClient.client.models.generateContent({
          model,
          contents: [{ role: "user", parts }],
          config: {
            systemInstruction: SYSTEM_PROMPT,
            responseMimeType: "application/json",
            responseJsonSchema: geminiSchema(),
            maxOutputTokens: 16000,
          },
        });
      } catch (err) {
        if (err instanceof GeminiApiError) {
          console.error("[rubric-ai] gemini", err.status, err.message);
          if (err.status === 401 || err.status === 403) throw new HttpError(503, "The AI service is not set up (key rejected)");
          // 503 from Gemini is "this model is experiencing high demand" — busy, not broken
          if (err.status === 429 || err.status === 503) throw new HttpError(429, "The AI service is busy, try again in a minute");
          if (err.status === 400) throw new HttpError(422, "The AI could not read this brief or its files");
          throw new HttpError(502, "The AI service failed");
        }
        console.error("[rubric-ai] gemini", err);
        throw new HttpError(503, "The AI service is not available");
      }

      if (response.promptFeedback?.blockReason) throw new HttpError(422, "The AI declined this request");
      const finish = response.candidates?.[0]?.finishReason;
      if (finish === "SAFETY" || finish === "RECITATION" || finish === "PROHIBITED_CONTENT" || finish === "BLOCKLIST") {
        throw new HttpError(422, "The AI declined this request");
      }
      if (finish === "MAX_TOKENS") throw new HttpError(502, "The AI's answer was cut off");
      return parseJson(response.text);
    },
  };
}

/** The Suggestion schema as plain JSON Schema, without the `$schema` marker (Gemini takes a subset of JSON Schema). */
function geminiSchema() {
  const { $schema: _drop, ...schema } = zv4.toJSONSchema(SuggestionSchema) as Record<string, unknown>;
  return schema;
}

function parseJson(text: string | undefined): Suggestion {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    throw new HttpError(502, "The AI's answer could not be read");
  }
  const ok = SuggestionSchema.safeParse(data);
  if (!ok.success) throw new HttpError(502, "The AI's answer could not be read");
  return ok.data;
}

// ── Anthropic Claude ─────────────────────────────────────────────────────────

let anthropicClient: Anthropic | undefined;

function claude(): RubricAiProvider {
  const model = process.env.RUBRIC_AI_MODEL || "claude-opus-5-5";
  return {
    name: "anthropic",
    model,
    async ask(req, read, fix) {
      anthropicClient ??= new Anthropic({ timeout: 180_000, maxRetries: 2 });
      const blocks: Anthropic.Beta.BetaContentBlockParam[] = [];
      for (const p of read.parts) {
        blocks.push({ type: "text", text: `Attached file: ${p.name}` });
        if (p.type === "pdf") blocks.push({ type: "document", title: p.name, source: { type: "base64", media_type: "application/pdf", data: p.base64 } });
        else if (p.type === "image") blocks.push({ type: "image", source: { type: "base64", media_type: p.mimeType as "image/png", data: p.base64 } });
        else blocks.push({ type: "document", title: p.name, source: { type: "text", media_type: "text/plain", data: p.text } });
      }
      blocks.push({ type: "text", text: userPrompt(req, read, fix) });

      let response;
      try {
        response = await anthropicClient.beta.messages.parse({
          model,
          max_tokens: 16000,
          thinking: { type: "adaptive" },
          output_config: { effort: "medium", format: betaZodOutputFormat(SuggestionSchema) },
          // A declined request is re-run on a fallback model chosen by the API instead of failing outright.
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: blocks }],
        });
      } catch (err) {
        if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
          console.error("[rubric-ai] credentials rejected:", err.message);
          throw new HttpError(503, "The AI service is not set up (credentials rejected)");
        }
        if (err instanceof Anthropic.RateLimitError) throw new HttpError(429, "The AI service is busy, try again in a minute");
        if (err instanceof Anthropic.BadRequestError) {
          console.error("[rubric-ai] bad request:", err.message);
          throw new HttpError(422, "The AI could not read this brief or its files");
        }
        if (err instanceof Anthropic.APIConnectionError || err instanceof Anthropic.CredentialsError) {
          // could not reach the API, or no credentials at all
          console.error("[rubric-ai]", err.message);
          throw new HttpError(503, "The AI service is not available");
        }
        if (err instanceof Anthropic.APIError) {
          console.error("[rubric-ai]", err.status, err.message);
          throw new HttpError(502, "The AI service failed");
        }
        if (err instanceof Anthropic.AnthropicError) {
          // e.g. the answer did not match the schema ("Failed to parse structured output")
          console.error("[rubric-ai]", err.message);
          throw new HttpError(502, "The AI's answer could not be read");
        }
        throw err;
      }
      if (response.stop_reason === "refusal") throw new HttpError(422, "The AI declined this request");
      if (response.stop_reason === "max_tokens") throw new HttpError(502, "The AI's answer was cut off");
      if (!response.parsed_output) throw new HttpError(502, "The AI's answer could not be read");
      return response.parsed_output;
    },
  };
}
