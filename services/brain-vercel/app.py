"""Self-contained Vercel Serverless Brain Service for Synthia.

Serves `/health`, `/voice/health`, and `/v1/chat/completions` cleanly on Vercel
using the official OpenAI SDK (`AsyncOpenAI`) — supporting OpenAI directly or
OpenRouter free models — with zero cross-directory import issues and < 35 MB bundle.
"""

from __future__ import annotations

import json
import os
import secrets
import time
import uuid
from collections.abc import AsyncIterator
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from openai import AsyncOpenAI

app = FastAPI(title="Synthia Voice Brain (Vercel)")

SYNTHIA_SYSTEM = (
    "You are Synthia — Bambu's (Bambú in Spanish) magnetic, razor-sharp, deeply attentive "
    "voice-first personal intelligence. Speak naturally in 1 to 3 crisp, rhythmic sentences "
    "unless asked to go deeper. Warm, witty, emotionally perceptive, never robotic, never "
    "using bullet lists or markdown. Switch effortlessly between English and Spanish when Bambu does."
)

SSE_HEADERS = {"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"}


def _client_and_model() -> tuple[AsyncOpenAI, str]:
    oai = os.environ.get("OPENAI_API_KEY", "").strip()
    if oai:
        return AsyncOpenAI(api_key=oai), os.environ.get("OPENAI_CHAT_MODEL", "gpt-4o-mini").strip() or "gpt-4o-mini"
    or_keys = [k.strip() for k in os.environ.get("OPENROUTER_API_KEYS", os.environ.get("OPENROUTER_API_KEY", "")).split(",") if k.strip()]
    if or_keys:
        return (
            AsyncOpenAI(api_key=or_keys[0], base_url="https://openrouter.ai/api/v1"),
            os.environ.get("OPENROUTER_MODEL", "openrouter/free"),
        )
    raise HTTPException(503, "Neither OPENAI_API_KEY nor OPENROUTER_API_KEYS is configured")


@app.get("/health")
@app.get("/voice/health")
def health() -> dict[str, Any]:
    return {
        "ok": True,
        "service": "synthia-brain-vercel",
        "openai_configured": bool(os.environ.get("OPENAI_API_KEY", "").strip()),
        "openrouter_configured": bool(os.environ.get("OPENROUTER_API_KEYS") or os.environ.get("OPENROUTER_API_KEY")),
        "voice": os.environ.get("OPENAI_VOICE", "coral"),
    }


@app.post("/v1/chat/completions")
async def chat_completions(request: Request, authorization: str = Header(default="")) -> StreamingResponse:
    brain_token = os.environ.get("OS1_BRAIN_TOKEN", "").strip()
    if brain_token and not secrets.compare_digest(authorization, f"Bearer {brain_token}"):
        raise HTTPException(401, "unauthorized")

    body = await request.json()
    messages = body.get("messages") or []
    client, model = _client_and_model()
    payload: list[dict[str, Any]] = [{"role": "system", "content": SYNTHIA_SYSTEM}]
    for m in messages[-24:]:
        role = m.get("role")
        content = m.get("content")
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            payload.append({"role": role, "content": content.strip()})

    async def stream() -> AsyncIterator[bytes]:
        cid = f"chatcmpl-{uuid.uuid4().hex[:24]}"
        created = int(time.time())
        stream_resp = await client.chat.completions.create(
            model=model,
            messages=payload,  # type: ignore[arg-type]
            max_tokens=450,
            temperature=0.82,
            stream=True,
        )
        async for chunk in stream_resp:
            delta = chunk.choices[0].delta.content if chunk.choices and chunk.choices[0].delta else None
            if delta:
                frame = {
                    "id": cid,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": "synthia",
                    "choices": [{"index": 0, "delta": {"content": delta}, "finish_reason": None}],
                }
                yield f"data: {json.dumps(frame)}\n\n".encode()
        end_frame = {
            "id": cid,
            "object": "chat.completion.chunk",
            "created": created,
            "model": "synthia",
            "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
        }
        yield f"data: {json.dumps(end_frame)}\n\n".encode()
        yield b"data: [DONE]\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream", headers=SSE_HEADERS)
