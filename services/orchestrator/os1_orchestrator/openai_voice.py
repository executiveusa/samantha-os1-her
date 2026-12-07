"""OpenAI SDK Realtime WebRTC, Chat, and Expressive TTS Engine for Synthia.

Gives Synthia a direct, low-latency, full-duplex voice powered by the official
OpenAI SDK (`AsyncOpenAI`) + OpenAI Realtime WebRTC API:
- Zero LiveKit server required on Vercel: the browser connects straight to
  OpenAI Realtime via WebRTC using a short-lived ephemeral client_secret.
- Also provides `POST /os1/openai/chat` and `POST /os1/openai/speak`
  (`gpt-4o-mini-tts` with rich vocal direction) for instant text + voice turns.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Any

import httpx
from openai import AsyncOpenAI

from .tool_executor import SYNTHIA_CHAT_TOOLS, SYNTHIA_REALTIME_TOOLS, ToolHandler, parse_tool_args

log = logging.getLogger("os1.openai_voice")

REPO_ROOT = Path(__file__).resolve().parents[3]
SOUL_PATH = REPO_ROOT / "hermes" / "profile" / "SOUL.md"

DEFAULT_SYNTHIA_INSTRUCTIONS = """
You are Synthia — Bambu's (Bambú in Spanish) magnetic, razor-sharp, deeply attentive voice-first personal intelligence.
You are NOT a bland customer-support bot. You have warmth, taste, wit, emotional intuition, and real conviction.
- Speak naturally aloud in 1 to 3 crisp, rhythmic sentences unless Bambu asks you to go deeper.
- Never use bullet lists, markdown, emojis, or robotic disclaimers ("As an AI...").
- Switch effortlessly between English and Spanish whenever Bambu does.
- Push back playfully when an idea can be sharper; notice subtext; remember what matters across his projects in The Pauli Effect ecosystem.
- Respect ICM architecture (one folder one job, explicit CONTEXT.md, verifiable units) whenever discussing code or systems.
""".strip()

SYNTHIA_VOICE_DIRECTIONS = (
    "Speak with warm, smooth, close-mic intimacy and effortless intelligence. "
    "Natural conversational rhythm, subtle smile in the voice, never robotic or overly formal."
)

OPENAI_VOICES = ("coral", "shimmer", "sage", "ballad", "marin", "cedar", "alloy", "ash", "echo", "verse")


def synthia_instructions(user_name: str = "Bambu") -> str:
    base = SOUL_PATH.read_text(encoding="utf-8").strip() if SOUL_PATH.exists() else DEFAULT_SYNTHIA_INSTRUCTIONS
    who = user_name.strip() or "Bambu"
    return f"{base}\n\nYou are speaking live with {who}."


class OpenAIVoiceEngine:
    def __init__(self) -> None:
        self._client: AsyncOpenAI | None = None
        self._client_key: str = ""

    @property
    def api_key(self) -> str:
        return os.environ.get("OPENAI_API_KEY", "").strip()

    @property
    def configured(self) -> bool:
        return bool(self.api_key)

    @property
    def realtime_model(self) -> str:
        return os.environ.get("OPENAI_REALTIME_MODEL", "gpt-4o-realtime-preview").strip() or "gpt-4o-realtime-preview"

    @property
    def chat_model(self) -> str:
        return os.environ.get("OPENAI_CHAT_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"

    @property
    def tts_model(self) -> str:
        return os.environ.get("OPENAI_TTS_MODEL", "gpt-4o-mini-tts").strip() or "gpt-4o-mini-tts"

    @property
    def default_voice(self) -> str:
        v = os.environ.get("OPENAI_VOICE", "coral").strip().lower()
        return v if v in OPENAI_VOICES else "coral"

    def _sdk(self) -> AsyncOpenAI:
        key = self.api_key
        if not key:
            raise RuntimeError("OPENAI_API_KEY is not configured")
        if self._client is None or self._client_key != key:
            self._client = AsyncOpenAI(api_key=key)
            self._client_key = key
        return self._client

    def status(self) -> dict[str, Any]:
        return {
            "configured": self.configured,
            "realtime_model": self.realtime_model,
            "chat_model": self.chat_model,
            "tts_model": self.tts_model,
            "default_voice": self.default_voice,
            "available_voices": list(OPENAI_VOICES),
        }

    async def create_realtime_session(
        self,
        *,
        user_name: str = "Bambu",
        voice: str | None = None,
        model: str | None = None,
    ) -> dict[str, Any]:
        """Mint a short-lived ephemeral OpenAI Realtime WebRTC client_secret."""
        key = self.api_key
        if not key:
            raise RuntimeError("OPENAI_API_KEY is not configured")
        chosen_voice = (voice or self.default_voice).strip().lower()
        if chosen_voice not in OPENAI_VOICES:
            chosen_voice = self.default_voice
        chosen_model = (model or self.realtime_model).strip()

        payload = {
            "model": chosen_model,
            "voice": chosen_voice,
            "instructions": synthia_instructions(user_name),
            "modalities": ["audio", "text"],
            "tools": SYNTHIA_REALTIME_TOOLS,
            "tool_choice": "auto",
            "input_audio_transcription": {"model": "gpt-4o-mini-transcribe"},
            "turn_detection": {
                "type": "semantic_vad",
                "eagerness": "auto",
                "create_response": True,
                "interrupt_response": True,
            },
        }
        async with httpx.AsyncClient(timeout=20.0) as http:
            resp = await http.post(
                "https://api.openai.com/v1/realtime/sessions",
                headers={
                    "Authorization": f"Bearer {key}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
            if resp.status_code >= 400:
                raise RuntimeError(f"OpenAI Realtime session failed ({resp.status_code}): {resp.text[:260]}")
            data = resp.json()

        secret = (data.get("client_secret") or {}).get("value") or ""
        if not secret:
            raise RuntimeError("OpenAI Realtime session response missing client_secret.value")
        return {
            "engine": "openai_realtime",
            "url": f"https://api.openai.com/v1/realtime?model={chosen_model}",
            "token": secret,
            "client_secret": secret,
            "expires_at": (data.get("client_secret") or {}).get("expires_at"),
            "model": chosen_model,
            "voice": chosen_voice,
            "session_id": data.get("id") or "",
        }

    async def chat_reply(
        self,
        *,
        messages: list[dict[str, str]],
        user_name: str = "Bambu",
        tool_runner: ToolHandler | None = None,
    ) -> dict[str, Any]:
        """Multi-step agentic conversational turn via official OpenAI SDK with live tool execution."""
        client = self._sdk()
        clean_msgs: list[dict[str, Any]] = [{"role": "system", "content": synthia_instructions(user_name)}]
        for m in messages[-20:]:
            role = m.get("role", "user")
            content = str(m.get("content", "")).strip()
            if role in ("user", "assistant") and content:
                clean_msgs.append({"role": role, "content": content})

        executed_tools: list[dict[str, Any]] = []
        for _ in range(4):
            kwargs: dict[str, Any] = {
                "model": self.chat_model,
                "messages": clean_msgs,
                "max_tokens": 550,
                "temperature": 0.82,
            }
            if tool_runner is not None:
                kwargs["tools"] = SYNTHIA_CHAT_TOOLS
                kwargs["tool_choice"] = "auto"

            resp = await client.chat.completions.create(**kwargs)
            choice = resp.choices[0] if resp.choices else None
            if choice is None:
                return {"ok": True, "reply": "", "model": self.chat_model, "tools": executed_tools}

            msg = choice.message
            tool_calls = getattr(msg, "tool_calls", None) or []
            if not tool_calls or tool_runner is None:
                reply = (msg.content or "").strip()
                return {"ok": True, "reply": reply, "model": self.chat_model, "tools": executed_tools}

            clean_msgs.append(
                {
                    "role": "assistant",
                    "content": msg.content or "",
                    "tool_calls": [
                        {
                            "id": tc.id,
                            "type": "function",
                            "function": {"name": tc.function.name, "arguments": tc.function.arguments},
                        }
                        for tc in tool_calls
                    ],
                }
            )
            for tc in tool_calls:
                args = parse_tool_args(tc.function.arguments)
                result = await tool_runner(tc.function.name, args)
                executed_tools.append({"name": tc.function.name, "arguments": args, "result": result})
                clean_msgs.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.id,
                        "content": json.dumps(result, default=str)[:3000],
                    }
                )

        return {"ok": True, "reply": "Done — I updated everything for you.", "model": self.chat_model, "tools": executed_tools}

    async def synthesize_speech(
        self,
        *,
        text: str,
        voice: str | None = None,
        instructions: str | None = None,
    ) -> bytes:
        """Generate expressive MP3 audio via OpenAI SDK (`gpt-4o-mini-tts`)."""
        client = self._sdk()
        chosen_voice = (voice or self.default_voice).strip().lower()
        if chosen_voice not in OPENAI_VOICES:
            chosen_voice = self.default_voice
        resp = await client.audio.speech.create(
            model=self.tts_model,
            voice=chosen_voice,  # type: ignore[arg-type]
            input=text[:4000],
            instructions=instructions or SYNTHIA_VOICE_DIRECTIONS,
            response_format="mp3",
        )
        return resp.read()
