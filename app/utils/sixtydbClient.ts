/**
 * 60db full REST/SSE/NDJSON client.
 *
 * Complements `sixtydbAgent.ts` (the realtime WS voice loop) with every
 * other surface documented at https://docs.60db.ai — TTS sync + NDJSON
 * stream, STT REST batch, LLM streaming SSE, voices discovery, model
 * catalogs. Every endpoint path / model name below is taken verbatim
 * from the public docs:
 *
 *   POST   /tts-synthesize             — sync TTS, returns base64 audio
 *   POST   /tts-stream                 — NDJSON of base64 chunks
 *   POST   /stt                        — multipart STT batch
 *   POST   /v1/chat/completions        — OpenAI-compatible chat (model: 60db-tiny)
 *   GET    /default-voices             — public voice library
 *   GET    /my-voices                  — caller's voices
 *   GET    /tts/models                 — TTS model list ("60db Fast", "60db Quality")
 *   GET    /stt/models                 — STT model list (id "60db-stt-v01")
 *   GET    /authentication ping        — via a 1-token chat completion
 *
 * Authentication everywhere: `Authorization: Bearer ${apiKey}`.
 */

const DEFAULT_API_BASE = "https://api.60db.ai";
const DEFAULT_VOICE_ID = "fbb75ed2-975a-40c7-9e06-38e30524a9a1";
const DEFAULT_LLM_MODEL = "60db-tiny";

export interface SixtyDbClientOptions {
  apiKey: string;
  apiBase?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatCompletionOptions {
  model?: string;
  temperature?: number;
  topK?: number;
  maxTokens?: number;
  // Pass-through for OpenAI-style tool/function calling (60db docs).
  tool?: unknown[];
}

export interface TtsSynthesisOptions {
  voiceId?: string;
  enhance?: boolean;
  speed?: number;
  stability?: number;
  similarity?: number;
  outputFormat?: "mp3" | "wav" | "ogg" | "flac";
}

export interface SttRestOptions {
  language?: string;
  languages?: string;
  keywords?: string;
  context?: string;
  diarize?: boolean;
  minSpeakers?: number;
  maxSpeakers?: number;
  returnTimestamps?: "none" | "word";
  includeConfidence?: boolean;
  scriptCorrection?: boolean;
}

export class SixtyDbClient {
  private readonly apiBase: string;
  private readonly apiKey: string;

  constructor(opts: SixtyDbClientOptions) {
    this.apiKey = opts.apiKey;
    this.apiBase = (opts.apiBase || DEFAULT_API_BASE).replace(/\/$/, "");
  }

  // ---- LLM --------------------------------------------------------------

  /** Synchronous chat completion. Returns the assistant's full reply. */
  async chat(messages: ChatMessage[], opts: ChatCompletionOptions = {}): Promise<string> {
    const res = await fetch(`${this.apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: this.jsonAuthHeaders(),
      body: JSON.stringify({
        model: opts.model || DEFAULT_LLM_MODEL,
        messages,
        stream: false,
        temperature: opts.temperature ?? 0.7,
        top_k: opts.topK ?? 20,
        max_tokens: opts.maxTokens,
        tool: opts.tool,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok) throw await this.errorFromResponse(res, "/v1/chat/completions");
    const data = await res.json();
    return (data?.choices?.[0]?.message?.content || "").trim();
  }

  /**
   * Streaming chat completion. Yields content deltas as the SSE stream
   * emits them, terminating cleanly on `data: [DONE]`.
   */
  async *chatStream(messages: ChatMessage[], opts: ChatCompletionOptions = {}): AsyncGenerator<string> {
    const res = await fetch(`${this.apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { ...this.jsonAuthHeaders(), Accept: "text/event-stream" },
      body: JSON.stringify({
        model: opts.model || DEFAULT_LLM_MODEL,
        messages,
        stream: true,
        temperature: opts.temperature ?? 0.7,
        top_k: opts.topK ?? 20,
        max_tokens: opts.maxTokens,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok || !res.body) throw await this.errorFromResponse(res, "/v1/chat/completions stream");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      leftover += decoder.decode(value, { stream: true });
      const lines = leftover.split("\n");
      leftover = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data: ")) continue;
        const payload = trimmed.slice(6);
        if (payload === "[DONE]") return;
        try {
          const data = JSON.parse(payload);
          const delta = data?.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch {
          /* tolerate malformed lines */
        }
      }
    }
  }

  // ---- TTS sync REST ----------------------------------------------------

  /**
   * POST /tts-synthesize — one-shot synthesis. Returns the decoded audio
   * bytes plus the docs-documented metadata (sample_rate, duration_seconds, …).
   */
  async ttsSynthesize(text: string, opts: TtsSynthesisOptions = {}): Promise<{
    audio: Uint8Array;
    sampleRate: number;
    durationSeconds: number;
    outputFormat: string;
  }> {
    const res = await fetch(`${this.apiBase}/tts-synthesize`, {
      method: "POST",
      headers: this.jsonAuthHeaders(),
      body: JSON.stringify({
        text,
        voice_id: opts.voiceId || DEFAULT_VOICE_ID,
        enhance: opts.enhance ?? true,
        speed: opts.speed ?? 1,
        stability: opts.stability ?? 50,
        similarity: opts.similarity ?? 75,
        output_format: opts.outputFormat || "mp3",
      }),
    });
    if (!res.ok) throw await this.errorFromResponse(res, "/tts-synthesize");
    const data = await res.json();
    if (!data?.success || !data?.audio_base64) {
      throw new Error(`60db /tts-synthesize empty: ${data?.message ?? "unknown"}`);
    }
    return {
      audio: base64ToUint8Array(data.audio_base64),
      sampleRate: data.sample_rate,
      durationSeconds: data.duration_seconds,
      outputFormat: data.output_format,
    };
  }

  // ---- TTS NDJSON stream ------------------------------------------------

  /**
   * POST /tts-stream — yields decoded audio bytes per NDJSON chunk so
   * the caller can pipe into a MediaSource or AudioContext as they arrive.
   */
  async *ttsStream(text: string, opts: TtsSynthesisOptions = {}): AsyncGenerator<Uint8Array> {
    const res = await fetch(`${this.apiBase}/tts-stream`, {
      method: "POST",
      headers: this.jsonAuthHeaders(),
      body: JSON.stringify({
        text,
        voice_id: opts.voiceId || DEFAULT_VOICE_ID,
        output_format: opts.outputFormat || "mp3",
      }),
    });
    if (!res.ok || !res.body) throw await this.errorFromResponse(res, "/tts-stream");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let leftover = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      leftover += decoder.decode(value, { stream: true });
      const lines = leftover.split("\n");
      leftover = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let msg: { type?: string; audioContent?: string };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "error") throw new Error(`60db /tts-stream error: ${line.slice(0, 200)}`);
        if (msg.type === "complete") return;
        if (msg.audioContent) yield base64ToUint8Array(msg.audioContent);
      }
    }
  }

  // ---- STT REST batch ---------------------------------------------------

  /** POST /stt with multipart upload — returns the docs response object. */
  async sttTranscribe(file: Blob, filename: string, opts: SttRestOptions = {}): Promise<{
    requestId?: string;
    text: string;
    language?: string;
    languageName?: string;
    durationSec?: number;
    segments?: unknown[];
    words?: unknown[];
  }> {
    const form = new FormData();
    form.append("file", file, filename);
    if (opts.language) form.append("language", opts.language);
    if (opts.languages) form.append("languages", opts.languages);
    if (opts.keywords) form.append("keywords", opts.keywords);
    if (opts.context) form.append("context", opts.context);
    if (typeof opts.minSpeakers === "number") form.append("min_speakers", String(opts.minSpeakers));
    if (typeof opts.maxSpeakers === "number") form.append("max_speakers", String(opts.maxSpeakers));
    if (opts.returnTimestamps) form.append("return_timestamps", opts.returnTimestamps);
    if (typeof opts.diarize === "boolean") form.append("diarize", opts.diarize ? "true" : "false");
    if (typeof opts.includeConfidence === "boolean")
      form.append("include_confidence", opts.includeConfidence ? "true" : "false");
    if (typeof opts.scriptCorrection === "boolean")
      form.append("script_correction", opts.scriptCorrection ? "true" : "false");

    const res = await fetch(`${this.apiBase}/stt`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}` },
      body: form,
    });
    if (!res.ok) throw await this.errorFromResponse(res, "/stt");
    const data = await res.json();
    return {
      requestId: data.request_id,
      text: (data.text || "").trim(),
      language: data.language,
      languageName: data.language_name,
      durationSec: data.duration_sec,
      segments: data.segments,
      words: data.words,
    };
  }

  // ---- Discovery: voices + models --------------------------------------

  /** GET /default-voices — public voice library. */
  listDefaultVoices(): Promise<unknown[]> {
    return this.getList("/default-voices");
  }

  /** GET /my-voices — voices in the caller's account. */
  listMyVoices(): Promise<unknown[]> {
    return this.getList("/my-voices");
  }

  /** GET /tts/models — "60db Fast" and "60db Quality" per docs. */
  listTtsModels(): Promise<unknown[]> {
    return this.getList("/tts/models");
  }

  /** GET /stt/models — current model id "60db-stt-v01" per docs. */
  listSttModels(): Promise<unknown[]> {
    return this.getList("/stt/models");
  }

  // ---- helpers ----------------------------------------------------------

  private async getList(path: string): Promise<unknown[]> {
    const res = await fetch(`${this.apiBase}${path}`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    if (!res.ok) throw await this.errorFromResponse(res, path);
    const body = await res.json();
    return Array.isArray(body?.data) ? body.data : [];
  }

  private jsonAuthHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };
  }

  private async errorFromResponse(res: Response, label: string): Promise<Error> {
    const body = await res.text().catch(() => "");
    return new Error(`60db ${label} ${res.status}: ${body.slice(0, 300)}`);
  }
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
