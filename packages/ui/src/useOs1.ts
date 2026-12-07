import { useCallback, useEffect, useRef, useState } from "react";
import {
  ConnectionState,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  Room,
  RoomEvent,
  Track,
} from "livekit-client";
import type {
  ActiveSurface,
  AgentState,
  ConnectorPolicy,
  MemoryCategory,
  Os1BusState,
  Os1Config,
  Os1State,
  Phase,
  WorkItem,
} from "./types";

export type { AgentState, Os1BusState, Os1Config, Os1State, Phase, WorkItem };

const INITIAL: Os1State = {
  connection: "idle",
  phase: "preflight",
  agentState: "initializing",
  chips: [],
  work: [],
  voice: "",
  agentLine: "",
  userLine: "",
};

export const INITIAL_BUS: Os1BusState = {
  connected: false,
  activeSurface: "conversation",
  mood: { warmth: 0.45, pace: 0.45, overwhelm: 0.15, compactMode: false },
  runs: [],
  canvas: null,
  pendingAction: null,
  undoToast: null,
  rememberedShimmer: null,
  memories: [],
  connectors: [],
  inbox: [],
  voice: { voiceKey: "voice_1_warm", speed: 0.96, temperature: 0.72, styleNote: "" },
  cua: {
    connected: false,
    status: "disconnected",
    manifest: {
      version: "3",
      mode: "bounded",
      allowedApps: ["Finder", "Notes", "Calendar", "Safari", "Google Chrome", "Preview", "Music"],
      allowedPaths: ["~/Desktop", "~/Documents", "~/Downloads"],
      blockedApps: ["Terminal", "iTerm", "Keychain Access", "System Settings", "1Password", "Bitwarden"],
      telemetryEnabled: false,
    },
    recentActivity: [],
  },
  herComputer: { online: true, resolution: "1920x1080", recentActivity: [] },
  visiblePhrases: [],
};

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface TokenResponse {
  engine: "drama3" | "live3" | "openai_realtime";
  url: string;
  token: string;
  client_secret?: string;
  model?: string;
  voice?: string;
  session_id?: string;
  brain_url?: string;
}

export function useOs1(config: Os1Config) {
  const [state, setState] = useState<Os1State>(INITIAL);
  const [bus, setBus] = useState<Os1BusState>(INITIAL_BUS);
  const [runtimeToken, setRuntimeToken] = useState<string>(() => config.clientToken ?? "");
  const effectiveToken = runtimeToken || config.clientToken || "";
  const room = useRef<Room | null>(null);
  const oaiPc = useRef<RTCPeerConnection | null>(null);
  const oaiDc = useRef<RTCDataChannel | null>(null);
  const oaiMic = useRef<MediaStream | null>(null);
  const oaiAnalyser = useRef<AnalyserNode | null>(null);
  const oaiFreq = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const attachedAudio = useRef<Set<HTMLMediaElement>>(new Set());
  const levels = useRef({ agent: 0, user: 0 });
  const engine = useRef<TokenResponse["engine"]>("openai_realtime");
  const events = useRef<{ close: () => void } | null>(null);
  const switching = useRef(false);
  const connectRef = useRef<(name?: string) => Promise<void>>(async () => {});

  const saveClientToken = useCallback((token: string) => {
    const cleaned = token.trim();
    setRuntimeToken(cleaned);
    try {
      if (cleaned) window.localStorage.setItem("os1_client_token", cleaned);
    } catch {
      /* ignore */
    }
  }, []);

  const apiFetch = useCallback(
    async (path: string, init?: RequestInit) => {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(effectiveToken ? { Authorization: `Bearer ${effectiveToken}` } : {}),
        ...((init?.headers as Record<string, string>) ?? {}),
      };
      const resp = await fetch(`${config.orchestratorUrl.replace(/\/$/, "")}${path}`, { ...init, headers });
      return resp;
    },
    [config.orchestratorUrl, effectiveToken],
  );

  // Subscribe to the orchestrator's realtime WS /os1/events state bus (works even with voice off).
  useEffect(() => {
    if (window.location.hash.includes("preview=")) return;
    let alive = true;
    let ws: WebSocket | null = null;
    let retryTimer = 0;

    const applySnapshot = (snap: Partial<Os1BusState>) => {
      setBus((prev) => ({
        ...prev,
        ...snap,
        connected: true,
      }));
    };

    const loadHttp = async () => {
      try {
        const res = await apiFetch("/os1/state");
        if (res.ok && alive) applySnapshot((await res.json()) as Partial<Os1BusState>);
      } catch {
        /* orchestrator may be starting */
      }
    };

    const openWs = () => {
      if (!alive) return;
      const base = config.orchestratorUrl.replace(/\/$/, "").replace(/^http/, "ws");
      const tokenQ = effectiveToken ? `?token=${encodeURIComponent(effectiveToken)}` : "";
      try {
        ws = new WebSocket(`${base}/os1/events${tokenQ}`);
        ws.onmessage = (ev) => {
          try {
            const data = JSON.parse(String(ev.data)) as Partial<Os1BusState> & { type?: string; url?: string };
            if (data.type === "snapshot") applySnapshot(data);
            else if (data.type === "open_url" && typeof data.url === "string" && data.url.startsWith("https://connect.composio.dev/")) {
              window.open(data.url, "_blank", "noopener");
            }
          } catch {
            /* ignore malformed frames */
          }
        };
        ws.onopen = () => setBus((b) => ({ ...b, connected: true }));
        ws.onclose = () => {
          if (alive) retryTimer = window.setTimeout(openWs, 6000);
        };
        ws.onerror = () => ws?.close();
      } catch {
        if (alive) retryTimer = window.setTimeout(openWs, 6000);
      }
    };

    void loadHttp();
    openWs();
    // HTTP fallback poll keeps state alive on serverless deployments (e.g. Vercel) where WS is unavailable.
    const pollTimer = window.setInterval(() => {
      if (alive && (!ws || ws.readyState !== WebSocket.OPEN)) void loadHttp();
    }, 5000);
    return () => {
      alive = false;
      window.clearTimeout(retryTimer);
      window.clearInterval(pollTimer);
      ws?.close();
    };
  }, [apiFetch, config.orchestratorUrl, effectiveToken]);

  /** live3: Fish's client protocol takes text as a `user.message` on the `client-event` topic. */
  const sendFish = useCallback(async (text: string) => {
    const payload = new TextEncoder().encode(JSON.stringify({ type: "user.message", text }));
    await room.current?.localParticipant.publishData(payload, { reliable: true, topic: "client-event" });
  }, []);

  const readAgent = useCallback((p: Participant) => {
    const a = p.attributes;
    setState((s) => ({
      ...s,
      agentState: (a["lk.agent.state"] as AgentState) ?? s.agentState,
      phase: (a["os1.phase"] as Phase) ?? s.phase,
      chips: parseJson(a["os1.chips"], s.chips),
      work: parseJson(a["os1.work"], s.work),
      voice: a["os1.voice"] ?? s.voice,
    }));
    if (a["os1.handoff"] === "live3" && engine.current === "drama3" && !switching.current) {
      switching.current = true;
      void (async () => {
        await room.current?.disconnect();
        await connectRef.current();
        switching.current = false;
      })();
    }
  }, []);

  const connect = useCallback(
    async (name?: string) => {
      setState((s) => ({ ...s, connection: "connecting", error: undefined }));
      try {
        const resp = await apiFetch("/os1/token", {
          method: "POST",
          body: JSON.stringify({ name }),
        });
        if (!resp.ok) throw new Error((await resp.json().catch(() => ({}))).detail ?? `token ${resp.status}`);
        const t = (await resp.json()) as TokenResponse;
        const { url, token } = t;
        engine.current = t.engine ?? "drama3";
        events.current?.close();
        events.current = null;

        // Native OpenAI Realtime WebRTC path — works directly on Vercel & VPS with sub-300ms full-duplex voice.
        if (engine.current === "openai_realtime") {
          oaiPc.current?.close();
          oaiMic.current?.getTracks().forEach((tr) => tr.stop());
          const pc = new RTCPeerConnection();
          oaiPc.current = pc;

          pc.ontrack = (ev) => {
            const stream = ev.streams[0];
            if (!stream) return;
            const el = document.createElement("audio");
            el.autoplay = true;
            el.srcObject = stream;
            attachedAudio.current.add(el);
            document.body.appendChild(el);
            try {
              const actx = new AudioContext();
              const src = actx.createMediaStreamSource(stream);
              const an = actx.createAnalyser();
              an.fftSize = 128;
              src.connect(an);
              oaiAnalyser.current = an;
              oaiFreq.current = new Uint8Array(an.frequencyBinCount);
            } catch {
              /* audio analyser optional */
            }
          };

          const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
          oaiMic.current = mic;
          mic.getTracks().forEach((tr) => pc.addTrack(tr, mic));

          const dc = pc.createDataChannel("oai-events");
          oaiDc.current = dc;
          let currentTranscript = "";
          dc.onmessage = (ev) => {
            try {
              const msg = JSON.parse(String(ev.data)) as {
                type?: string;
                delta?: string;
                transcript?: string;
                name?: string;
                call_id?: string;
                arguments?: string;
              };
              if (msg.type === "response.audio_transcript.delta" && msg.delta) {
                currentTranscript += msg.delta;
                setState((s) => ({ ...s, agentState: "speaking", agentLine: currentTranscript }));
              } else if (msg.type === "response.audio_transcript.done") {
                currentTranscript = "";
                setState((s) => ({ ...s, agentState: "listening" }));
              } else if (msg.type === "input_audio_buffer.speech_started") {
                currentTranscript = "";
                setState((s) => ({ ...s, agentState: "listening" }));
              } else if (msg.type === "conversation.item.input_audio_transcription.completed" && msg.transcript) {
                const spoken = msg.transcript.trim();
                setState((s) => ({ ...s, userLine: spoken, agentState: "thinking" }));
                void apiFetch("/os1/actions", { method: "POST", body: JSON.stringify({ phrase: spoken, source: "voice" }) }).catch(() => undefined);
              } else if (msg.type === "response.function_call_arguments.done" && msg.name && msg.call_id) {
                // Execute Synthia's live 10x Systems Operator tool call mid-conversation!
                const toolName = msg.name;
                const callId = msg.call_id;
                let parsedArgs: Record<string, unknown> = {};
                try {
                  parsedArgs = msg.arguments ? (JSON.parse(msg.arguments) as Record<string, unknown>) : {};
                } catch {
                  parsedArgs = {};
                }
                setState((s) => ({ ...s, agentState: "thinking" }));
                void apiFetch("/os1/openai/tool-call", {
                  method: "POST",
                  body: JSON.stringify({ name: toolName, arguments: parsedArgs }),
                })
                  .then((r) => (r.ok ? r.json() : { ok: false, error: `HTTP ${r.status}` }))
                  .then((output) => {
                    if (output?.redirect_url && typeof output.redirect_url === "string" && output.redirect_url.startsWith("https://")) {
                      window.open(output.redirect_url, "_blank", "noopener");
                    }
                    if (dc.readyState === "open") {
                      dc.send(
                        JSON.stringify({
                          type: "conversation.item.create",
                          item: {
                            type: "function_call_output",
                            call_id: callId,
                            output: JSON.stringify(output).slice(0, 4000),
                          },
                        }),
                      );
                      dc.send(JSON.stringify({ type: "response.create" }));
                    }
                    // Refresh UI state snapshot so surfaces/cards appear immediately on serverless too
                    void apiFetch("/os1/state")
                      .then((r) => (r.ok ? r.json() : null))
                      .then((snap) => {
                        if (snap) setBus((prev) => ({ ...prev, ...(snap as Partial<Os1BusState>), connected: true }));
                      })
                      .catch(() => undefined);
                  })
                  .catch(() => undefined);
              }
            } catch {
              /* ignore non-json frames */
            }
          };

          dc.onopen = () => {
            dc.send(JSON.stringify({ type: "response.create" }));
          };

          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          const sdpResp = await fetch(url, {
            method: "POST",
            headers: { Authorization: `Bearer ${t.client_secret ?? token}`, "Content-Type": "application/sdp" },
            body: offer.sdp,
          });
          if (!sdpResp.ok) throw new Error(`OpenAI Realtime handshake failed (${sdpResp.status})`);
          await pc.setRemoteDescription({ type: "answer", sdp: await sdpResp.text() });

          setState((s) => ({
            ...s,
            connection: "connected",
            phase: "active",
            agentState: "listening",
            voice: t.voice ?? "coral",
            chips: ["Show me my inbox", "Show swarm", "Show memories"],
          }));
          return;
        }

        const r = new Room({ adaptiveStream: true, dynacast: true });
        room.current = r;
        r.on(RoomEvent.ParticipantAttributesChanged, (_changed, p) => {
          if (p !== r.localParticipant) readAgent(p);
        });
        r.on(RoomEvent.ParticipantConnected, (p: RemoteParticipant) => readAgent(p));
        r.on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
          if (track.kind === Track.Kind.Audio) {
            const el = track.attach();
            attachedAudio.current.add(el);
            document.body.appendChild(el);
          }
        });
        r.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
          if (track.kind === Track.Kind.Audio) {
            for (const el of track.detach()) {
              attachedAudio.current.delete(el);
              el.remove();
            }
          }
        });
        r.on(RoomEvent.ConnectionStateChanged, (cs) => {
          if (cs === ConnectionState.Disconnected && !switching.current) {
            attachedAudio.current.forEach((el) => el.remove());
            attachedAudio.current.clear();
            setState((s) => ({ ...s, connection: "idle" }));
          }
        });
        r.registerTextStreamHandler("lk.transcription", async (reader, participant) => {
          const mine = participant.identity === r.localParticipant.identity;
          let text = "";
          for await (const delta of reader) {
            text += delta;
            const line = text.trim();
            setState((s) => (mine ? { ...s, userLine: line } : { ...s, agentLine: line }));
          }
        });

        await r.connect(url, token);
        await r.localParticipant.setMicrophoneEnabled(true);
        r.remoteParticipants.forEach(readAgent);
        if (engine.current === "live3") {
          setState((s) => ({ ...s, phase: "active" }));
          if (t.session_id) {
            const brainBase = (t.brain_url || config.orchestratorUrl).replace(/\/$/, "");
            const pollUrl = `${brainBase}/os1/sessions/${t.session_id}/poll`;
            const headers = config.clientToken ? { Authorization: `Bearer ${config.clientToken}` } : undefined;
            const timer = window.setInterval(async () => {
              try {
                const res = await fetch(pollUrl, { headers });
                if (!res.ok) return;
                const data = (await res.json()) as { chips: string[]; events: { type: string; [k: string]: unknown }[] };
                setState((s) => ({ ...s, chips: data.chips }));
                for (const ev of data.events) {
                  if (ev.type === "work") setState((s) => ({ ...s, work: ev.items as WorkItem[] }));
                  else if (ev.type === "phase") setState((s) => ({ ...s, phase: ev.phase as Phase }));
                  else if (ev.type === "narrate") void sendFish(ev.text as string);
                }
              } catch {
                /* transient */
              }
            }, 1000);
            events.current = { close: () => window.clearInterval(timer) };
          }
        }
        setState((s) => ({ ...s, connection: "connected" }));
      } catch (err) {
        setState((s) => ({ ...s, connection: "error", error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [apiFetch, config.clientToken, readAgent, sendFish],
  );
  connectRef.current = connect;

  /** A tapped say-chip or typed line is sent as if spoken (and also checked by orchestrator pills). */
  const say = useCallback(
    async (phrase: string) => {
      const text = phrase.trim();
      if (!text) return;
      setState((s) => ({ ...s, userLine: text, agentState: "thinking" }));
      if (engine.current === "openai_realtime" && oaiDc.current?.readyState === "open") {
        oaiDc.current.send(
          JSON.stringify({
            type: "conversation.item.create",
            item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
          }),
        );
        oaiDc.current.send(JSON.stringify({ type: "response.create" }));
        void apiFetch("/os1/actions", { method: "POST", body: JSON.stringify({ phrase: text, source: "tap" }) }).catch(() => undefined);
        return;
      }
      if (room.current?.state === ConnectionState.Connected) {
        if (engine.current === "live3") await sendFish(text);
        else await room.current.localParticipant.sendText(text, { topic: "lk.chat" });
      } else {
        // Voice off: route straight through orchestrator pill matcher, then OpenAI chat fallback if unmatched!
        const res = await apiFetch("/os1/actions", { method: "POST", body: JSON.stringify({ phrase: text, source: "tap" }) })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (res?.matched && res.reply) {
          setState((s) => ({ ...s, agentLine: String(res.reply), agentState: "listening" }));
          return;
        }
        const chat = await apiFetch("/os1/openai/chat", {
          method: "POST",
          body: JSON.stringify({ messages: [{ role: "user", content: text }] }),
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        if (chat?.reply) {
          setState((s) => ({ ...s, agentLine: String(chat.reply), agentState: "listening" }));
        }
      }
    },
    [apiFetch, sendFish],
  );

  const dispatchAction = useCallback(
    async (opts: { phrase?: string; target?: string; action?: string; payload?: Record<string, unknown> }) => {
      if (opts.target === "surface" && opts.action) {
        setBus((b) => ({ ...b, activeSurface: opts.action as ActiveSurface }));
      }
      try {
        const res = await apiFetch("/os1/actions", {
          method: "POST",
          body: JSON.stringify({ ...opts, source: "tap" }),
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    },
    [apiFetch],
  );

  const setSurface = useCallback(
    (surface: ActiveSurface) => {
      setBus((b) => ({ ...b, activeSurface: surface }));
      void dispatchAction({ target: "surface", action: surface });
    },
    [dispatchAction],
  );

  const respondApproval = useCallback(
    async (actionId: string, choice: string) => {
      setBus((b) => (b.pendingAction?.id === actionId ? { ...b, pendingAction: null } : b));
      await apiFetch(`/os1/approvals/${actionId}/respond`, {
        method: "POST",
        body: JSON.stringify({ choice }),
      }).catch(() => undefined);
    },
    [apiFetch],
  );

  const undo = useCallback(
    async (undoId?: string) => {
      setBus((b) => ({ ...b, undoToast: null }));
      await apiFetch("/os1/undo", { method: "POST", body: JSON.stringify({ undo_id: undoId }) }).catch(() => undefined);
    },
    [apiFetch],
  );

  const addMemory = useCallback(
    async (category: MemoryCategory, summary: string, detail = "") => {
      await apiFetch("/os1/memories", {
        method: "POST",
        body: JSON.stringify({ category, summary, detail, source: "manual" }),
      }).catch(() => undefined);
    },
    [apiFetch],
  );

  const requestForgetMemory = useCallback(
    async (memoryId: string) => {
      await apiFetch("/os1/memories/forget", {
        method: "POST",
        body: JSON.stringify({ memory_id: memoryId, confirmed: false }),
      }).catch(() => undefined);
    },
    [apiFetch],
  );

  const updateConnector = useCallback(
    async (slug: string, patch: { policy?: ConnectorPolicy; connected?: boolean }) => {
      await apiFetch(`/os1/connectors/${slug}`, { method: "PATCH", body: JSON.stringify(patch) }).catch(() => undefined);
    },
    [apiFetch],
  );

  const connectConnector = useCallback(
    async (slug: string): Promise<{ ok: boolean; redirect_url?: string; message?: string }> => {
      try {
        const res = await apiFetch(`/os1/connectors/${slug}/connect`, { method: "POST" });
        return (await res.json()) as { ok: boolean; redirect_url?: string; message?: string };
      } catch {
        return { ok: false, message: "Orchestrator unreachable" };
      }
    },
    [apiFetch],
  );

  const updateVoice = useCallback(
    async (patch: { voiceKey?: string; speed?: number; temperature?: number; styleNote?: string }) => {
      setBus((b) => ({ ...b, voice: { ...b.voice, ...patch } }));
      await apiFetch("/os1/voices", { method: "PATCH", body: JSON.stringify(patch) }).catch(() => undefined);
    },
    [apiFetch],
  );

  const revokeCua = useCallback(async () => {
    // Also trigger local Electron kill switch if running inside Desktop app.
    try {
      const os1 = (window as unknown as { os1?: { cua?: { revokeAll?: () => Promise<void> } } }).os1;
      await os1?.cua?.revokeAll?.();
    } catch {
      /* ignore */
    }
    await apiFetch("/os1/your-computer/revoke", { method: "POST" }).catch(() => undefined);
  }, [apiFetch]);

  const fetchVncSession = useCallback(async () => {
    const res = await apiFetch("/os1/her-computer/vnc-session", { method: "POST" });
    if (!res.ok) throw new Error(`VNC session failed (${res.status})`);
    return (await res.json()) as { wsPath: string; password: string; readOnlyDefault: boolean; resolution: string };
  }, [apiFetch]);

  const enterWorkspace = useCallback(
    (name?: string) => {
      const who = (name || "Bambu").trim();
      setState((s) => ({
        ...s,
        phase: "active",
        agentState: "listening",
        agentLine: `I’m right here, ${who}.`,
        chips: ["Show me my inbox", "Show swarm", "Show memories", "Change your voice"],
        error: undefined,
      }));
    },
    [],
  );

  const disconnect = useCallback(async () => {
    events.current?.close();
    oaiDc.current?.close();
    oaiPc.current?.close();
    oaiMic.current?.getTracks().forEach((t) => t.stop());
    oaiDc.current = null;
    oaiPc.current = null;
    oaiMic.current = null;
    oaiAnalyser.current = null;
    attachedAudio.current.forEach((el) => el.remove());
    attachedAudio.current.clear();
    await room.current?.disconnect();
    room.current = null;
    setState(INITIAL);
  }, []);

  useEffect(() => {
    let frame = 0;
    const tick = () => {
      const r = room.current;
      if (r) {
        let agent = 0;
        r.remoteParticipants.forEach((p) => (agent = Math.max(agent, p.audioLevel)));
        levels.current = { agent, user: r.localParticipant.audioLevel };
      } else if (oaiAnalyser.current && oaiFreq.current) {
        oaiAnalyser.current.getByteFrequencyData(oaiFreq.current);
        let sum = 0;
        for (let i = 0; i < oaiFreq.current.length; i++) sum += oaiFreq.current[i];
        const norm = Math.min(1, sum / (oaiFreq.current.length * 140));
        levels.current = { agent: norm, user: 0 };
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      oaiPc.current?.close();
      oaiMic.current?.getTracks().forEach((t) => t.stop());
      void room.current?.disconnect();
    };
  }, []);

  return {
    state,
    bus,
    levels,
    connect,
    enterWorkspace,
    say,
    disconnect,
    saveClientToken,
    hasToken: Boolean(effectiveToken),
    dispatchAction,
    setSurface,
    respondApproval,
    undo,
    addMemory,
    requestForgetMemory,
    updateConnector,
    connectConnector,
    updateVoice,
    revokeCua,
    fetchVncSession,
  };
}
