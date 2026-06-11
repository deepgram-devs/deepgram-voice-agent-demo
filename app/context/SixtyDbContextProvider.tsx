"use client";

/**
 * 60db parallel of DeepgramContextProvider — manages a single
 * SixtyDbAgent instance per component tree and exposes the same
 * { socket, socketState, rateLimited, connectToDeepgram } surface so
 * App.js can be retargeted at 60db by changing the import only.
 *
 * Activate by setting NEXT_PUBLIC_VOICE_PROVIDER=sixtydb in .env and
 * swapping the provider in app/page.tsx (one line).
 */

import { createContext, useContext, useRef, useState, useCallback, ReactNode } from "react";
import { SixtyDbAgent, decodePcmBase64ToFloat32 } from "app/utils/sixtydbAgent";

interface SixtyDbContextValue {
  socket: { send(data: string): void } | null;
  socketState: number; // -1 idle | 0 connecting | 1 open | 2 error | 3 closed
  rateLimited: boolean;
  connectToDeepgram: () => Promise<void>; // name kept for App.js compatibility
  sendAudio: (pcm16: ArrayBuffer) => void;
  agent: SixtyDbAgent | null;
}

const SixtyDbContext = createContext<SixtyDbContextValue | null>(null);

export const SixtyDbContextProvider = ({ children }: { children: ReactNode }) => {
  const [socketState, setSocketState] = useState(-1);
  const [rateLimited, setRateLimited] = useState(false);
  const agentRef = useRef<SixtyDbAgent | null>(null);

  const connectToDeepgram = useCallback(async () => {
    setSocketState(0);
    try {
      const tokRes = await fetch("/api/sixtydb-key", { method: "POST" });
      if (!tokRes.ok) {
        setRateLimited(true);
        setSocketState(2);
        return;
      }
      const { api_key, error } = await tokRes.json();
      if (!api_key || error) {
        setSocketState(2);
        return;
      }

      const agent = new SixtyDbAgent({
        apiKey: api_key,
        voiceId: process.env.NEXT_PUBLIC_SIXTYDB_TTS_VOICE_ID,
        llmModel: process.env.NEXT_PUBLIC_SIXTYDB_LLM_MODEL,
      });
      agent.on("open", () => setSocketState(1));
      agent.on("close", () => setSocketState(3));
      agent.on("error", () => setSocketState(2));
      agent.on("agentAudio", (b64: string, sampleRate: number) => {
        // Feed the existing Web Audio playback path the same way the
        // Deepgram socket does — decode then enqueue an AudioBuffer.
        const float = decodePcmBase64ToFloat32(b64);
        const ev = new CustomEvent("sixtydb:audio", { detail: { float, sampleRate } });
        window.dispatchEvent(ev);
      });
      agent.on("transcript", (t: { text: string; isFinal: boolean }) => {
        const ev = new CustomEvent("sixtydb:transcript", { detail: t });
        window.dispatchEvent(ev);
      });
      agent.on("agentResponse", (text: string) => {
        const ev = new CustomEvent("sixtydb:response", { detail: { text } });
        window.dispatchEvent(ev);
      });

      await agent.connect();
      agentRef.current = agent;
    } catch (e) {
      console.error("60db connect error", e);
      setSocketState(2);
    }
  }, []);

  const sendAudio = useCallback((pcm16: ArrayBuffer) => {
    agentRef.current?.sendAudio(pcm16);
  }, []);

  // Lightweight socket-shim so App.js's `socket.send(JSON.string)` calls
  // for KeepAlive / UpdatePrompt / UpdateSpeak don't crash. 60db has no
  // equivalent "in-flight settings" frames yet, so we no-op them and
  // log instead of throwing.
  const socketShim = agentRef.current
    ? {
        send: (data: string) => {
          try {
            const msg = JSON.parse(data);
            if (msg.type === "KeepAlive") return;
            console.info("[60db] unsupported in-flight message:", msg.type);
          } catch {
            // ignore
          }
        },
      }
    : null;

  return (
    <SixtyDbContext.Provider
      value={{
        socket: socketShim,
        socketState,
        rateLimited,
        connectToDeepgram,
        sendAudio,
        agent: agentRef.current,
      }}
    >
      {children}
    </SixtyDbContext.Provider>
  );
};

export function useSixtyDb() {
  const ctx = useContext(SixtyDbContext);
  if (!ctx) throw new Error("useSixtyDb must be used inside SixtyDbContextProvider");
  return ctx;
}
