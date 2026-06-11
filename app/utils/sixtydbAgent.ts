/**
 * 60db voice agent — composes STT WS + LLM REST + TTS WS to mirror the
 * managed Deepgram Voice Agent flow this demo originally targets.
 *
 * Surfaces used (all from https://docs.60db.ai):
 *   STT  wss://api.60db.ai/ws/stt   (browser mode, linear PCM 16k)
 *   LLM  POST /v1/chat/completions  (60db-tiny, OpenAI-compatible)
 *   TTS  wss://api.60db.ai/ws/tts   (LINEAR16 24k → playback via AudioContext)
 *
 * The class exposes the same surface as the DeepgramContextProvider so
 * the React layer can swap providers via env without UI changes:
 *   - connect()
 *   - sendAudio(audioInt16: ArrayBuffer)
 *   - on('transcript' | 'agentAudio' | 'agentResponse' | 'error', cb)
 *   - close()
 */

const DEFAULT_API_BASE = "https://api.60db.ai";
const DEFAULT_VOICE_ID = "fbb75ed2-975a-40c7-9e06-38e30524a9a1";
const DEFAULT_LLM_MODEL = "60db-tiny";
const STT_SAMPLE_RATE = 16000;
const TTS_SAMPLE_RATE = 24000;

type AgentEvent =
  | "transcript"
  | "agentResponse"
  | "agentAudio"
  | "error"
  | "open"
  | "close";

type Listener = (...args: any[]) => void;

export interface SixtyDbAgentOptions {
  apiKey: string;
  apiBase?: string;
  voiceId?: string;
  llmModel?: string;
  systemPrompt?: string;
}

export class SixtyDbAgent {
  private sttWs?: WebSocket;
  private ttsWs?: WebSocket;
  private ttsContextId = `ctx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  private ttsReady = false;
  private sttConnected = false;
  private history: { role: string; content: string }[];
  private listeners: Partial<Record<AgentEvent, Listener[]>> = {};
  private inFlight = false;

  constructor(private readonly opts: SixtyDbAgentOptions) {
    this.history = [
      {
        role: "system",
        content:
          opts.systemPrompt ||
          "You are a friendly voice assistant. Reply in 1-2 short sentences.",
      },
    ];
  }

  on(event: AgentEvent, cb: Listener): void {
    (this.listeners[event] ||= []).push(cb);
  }

  private emit(event: AgentEvent, ...args: any[]): void {
    for (const l of this.listeners[event] || []) l(...args);
  }

  async connect(): Promise<void> {
    const base = (this.opts.apiBase || DEFAULT_API_BASE).replace(/\/$/, "");
    const wsBase = base.replace(/^https/, "wss").replace(/^http/, "ws");

    // ---- TTS WS ----
    const ttsUrl = `${wsBase}/ws/tts?apiKey=${encodeURIComponent(this.opts.apiKey)}`;
    this.ttsWs = new WebSocket(ttsUrl);
    this.ttsWs.binaryType = "arraybuffer";
    this.ttsWs.onmessage = (ev) => this.handleTtsMessage(ev.data);
    this.ttsWs.onerror = (e) => this.emit("error", e);

    // ---- STT WS ----
    const sttUrl = `${wsBase}/ws/stt?apiKey=${encodeURIComponent(this.opts.apiKey)}`;
    this.sttWs = new WebSocket(sttUrl);
    this.sttWs.binaryType = "arraybuffer";
    this.sttWs.onmessage = (ev) => this.handleSttMessage(ev.data);
    this.sttWs.onerror = (e) => this.emit("error", e);
    this.sttWs.onclose = () => this.emit("close");
    this.sttWs.onopen = () => this.emit("open");
  }

  private handleSttMessage(raw: any): void {
    let msg: any;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : null;
    } catch {
      return;
    }
    if (!msg) return;

    // First handshake frame: connection_established → send start config.
    if ("connection_established" in msg) {
      this.sttWs!.send(
        JSON.stringify({
          type: "start",
          languages: ["en"],
          config: {
            encoding: "linear",
            sample_rate: STT_SAMPLE_RATE,
            utterance_end_ms: 500,
            continuous_mode: true,
            interim_results_frequency: 300,
            audio_enhancement: "adaptive",
          },
        }),
      );
      return;
    }
    if (msg.type === "connected") {
      this.sttConnected = true;
      return;
    }
    if (msg.type === "transcription") {
      const text = (msg.text || "").trim();
      this.emit("transcript", { text, isFinal: !!msg.is_final, speechFinal: !!msg.speech_final });
      // Canonical final triggers an LLM turn.
      if (msg.is_final && msg.speech_final && text) {
        void this.runTurn(text);
      }
    }
  }

  private handleTtsMessage(raw: any): void {
    let msg: any;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : null;
    } catch {
      return;
    }
    if (!msg) return;

    if ("connection_established" in msg) {
      this.ttsWs!.send(
        JSON.stringify({
          create_context: {
            context_id: this.ttsContextId,
            voice_id: this.opts.voiceId || DEFAULT_VOICE_ID,
            audio_config: {
              audio_encoding: "LINEAR16",
              sample_rate_hertz: TTS_SAMPLE_RATE,
            },
          },
        }),
      );
      return;
    }
    if ("context_created" in msg) {
      this.ttsReady = true;
      return;
    }
    const chunk = msg.audio_chunk?.audioContent;
    if (chunk) {
      // Emit raw base64 — let the React side decode + queue via Web Audio.
      this.emit("agentAudio", chunk, TTS_SAMPLE_RATE);
    }
  }

  /** Send a microphone Int16 PCM frame (16k mono) to the STT socket. */
  sendAudio(pcm16: ArrayBuffer): void {
    if (!this.sttConnected || !this.sttWs || this.sttWs.readyState !== WebSocket.OPEN) return;
    // STT browser mode: JSON-enveloped base64 PCM.
    const b64 = base64FromArrayBuffer(pcm16);
    this.sttWs.send(
      JSON.stringify({
        type: "audio",
        audio: b64,
        encoding: "linear",
        sample_rate: STT_SAMPLE_RATE,
      }),
    );
  }

  private async runTurn(userText: string): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    this.history.push({ role: "user", content: userText });
    try {
      const reply = await this.callLlm();
      if (!reply) return;
      this.history.push({ role: "assistant", content: reply });
      this.emit("agentResponse", reply);
      await this.waitForTts();
      this.speak(reply);
    } catch (e) {
      this.emit("error", e);
    } finally {
      this.inFlight = false;
    }
  }

  private async callLlm(): Promise<string> {
    const base = (this.opts.apiBase || DEFAULT_API_BASE).replace(/\/$/, "");
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.opts.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.opts.llmModel || DEFAULT_LLM_MODEL,
        messages: this.history,
        stream: false,
        top_k: 20,
        chat_template_kwargs: { enable_thinking: false },
      }),
    });
    if (!res.ok) {
      throw new Error(`60db LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const data = await res.json();
    return (data?.choices?.[0]?.message?.content || "").trim();
  }

  private async waitForTts(): Promise<void> {
    if (this.ttsReady) return;
    return new Promise<void>((resolve) => {
      const tick = () => {
        if (this.ttsReady) resolve();
        else setTimeout(tick, 50);
      };
      tick();
    });
  }

  private speak(text: string): void {
    if (!this.ttsWs || this.ttsWs.readyState !== WebSocket.OPEN) return;
    this.ttsWs.send(JSON.stringify({ send_text: { context_id: this.ttsContextId, text } }));
    this.ttsWs.send(JSON.stringify({ flush_context: { context_id: this.ttsContextId } }));
  }

  close(): void {
    try {
      this.sttWs?.close();
    } catch {}
    try {
      this.ttsWs?.close();
    } catch {}
  }
}

function base64FromArrayBuffer(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

/**
 * Decode a base64 LINEAR16 PCM chunk into a Float32Array ready for an
 * AudioBuffer + AudioBufferSourceNode. Same primitive the existing demo
 * uses for Deepgram audio playback.
 */
export function decodePcmBase64ToFloat32(b64: string): Float32Array {
  const bin = atob(b64);
  const pcm = new Int16Array(bin.length / 2);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = (bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)) << 16 >> 16;
  }
  const float = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) float[i] = pcm[i] / 0x8000;
  return float;
}
