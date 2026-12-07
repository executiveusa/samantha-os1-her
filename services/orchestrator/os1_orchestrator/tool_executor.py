"""Synthia 10x Systems Operator — Tool Schema & Execution Engine.

Powers BOTH OpenAI Realtime WebRTC tool calls (`POST /os1/openai/tool-call`) and
OpenAI Chat multi-step agentic loops (`POST /os1/openai/chat`) with:
- Universal 1-click Composio OAuth (`connect_app`) + direct tool execution
- Live Gmail Spatial Inbox triage
- Second Brain SQLite FTS5 LLM Wiki search, note authoring & graph connection scanning
- Full GitHub ecosystem indexing & cross-project graph reasoning
- Hostinger VPS + Tailscale + Maus Bots fleet inspection & L3-gated control
- Live UI surface choreography & durable memory writes
- Lauren Tan's pstack + 10 ICM invariants self-update planning
"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from typing import Any

log = logging.getLogger("os1.tools")

MUTATING_TOOL_KEYWORDS = ("send", "delete", "trash", "remove", "pay", "charge", "transfer", "refund", "drop", "publish", "post_tweet")

RAW_TOOL_SPECS: list[dict[str, Any]] = [
    {
        "name": "connect_app",
        "description": "Start a 1-click Composio OAuth flow to connect ANY external app (gmail, googlecalendar, googledrive, slack, github, notion, linear, stripe, hubspot, discord, shopify, spotify, airtable, figma, twitter, linkedin, etc.). Opens the OAuth link directly in the user's browser.",
        "parameters": {
            "type": "object",
            "properties": {
                "app_slug": {"type": "string", "description": "Composio toolkit slug, e.g. 'gmail', 'slack', 'github', 'notion', 'stripe'"},
            },
            "required": ["app_slug"],
        },
    },
    {
        "name": "execute_composio_action",
        "description": "Execute a Composio v3 tool on any connected app. Read actions run immediately; write/send/delete/payment actions automatically trigger human confirmation.",
        "parameters": {
            "type": "object",
            "properties": {
                "tool_slug": {"type": "string", "description": "Exact Composio tool slug, e.g. 'GMAIL_FETCH_EMAILS', 'SLACK_LIST_CHANNELS', 'GITHUB_LIST_ISSUES'"},
                "arguments": {"type": "object", "description": "JSON arguments for the tool"},
            },
            "required": ["tool_slug"],
        },
    },
    {
        "name": "triage_inbox",
        "description": "Open Bambu's Spatial Inbox, fetch recent Gmail messages via Composio if connected, and score them with Jev.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "search_second_brain",
        "description": "Search Bambu's SQLite FTS5 LLM Wiki and Second Brain notes + indexed GitHub repositories.",
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string", "description": "Search query"}},
            "required": ["query"],
        },
    },
    {
        "name": "save_wiki_note",
        "description": "Create or update a linked Markdown note in Bambu's SQLite LLM Wiki (supports [[wikilinks]]).",
        "parameters": {
            "type": "object",
            "properties": {
                "slug": {"type": "string", "description": "URL-safe note slug, e.g. 'ideas/synthia-roadmap'"},
                "title": {"type": "string"},
                "body": {"type": "string", "description": "Markdown body; use [[other-slug]] to link nodes"},
                "tags": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["slug", "title", "body"],
        },
    },
    {
        "name": "scan_ecosystem_connections",
        "description": "Scan Bambu's Second Brain and GitHub knowledge graph to find the highest-leverage unlinked connections across projects.",
        "parameters": {
            "type": "object",
            "properties": {"limit": {"type": "integer", "default": 6}},
        },
    },
    {
        "name": "sync_github_repos",
        "description": "Fetch and index Bambu's GitHub repositories into the SQLite LLM Wiki and synthesize cross-repo stack edges.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "server_fleet_status",
        "description": "Inspect Bambu's Hostinger VPS, Tailscale bridge, and Maus Bots fleet status.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "control_maus_bot",
        "description": "Check status/logs of a Maus Bot (immediate) or request approval to restart/start/stop it.",
        "parameters": {
            "type": "object",
            "properties": {
                "bot_name": {"type": "string", "description": "Bot name, e.g. 'openmausbot' or 'nwkids-hermes-webui'"},
                "action": {"type": "string", "enum": ["status", "logs", "restart", "start", "stop"]},
            },
            "required": ["bot_name", "action"],
        },
    },
    {
        "name": "show_surface",
        "description": "Switch Synthia's live visual UI surface while speaking.",
        "parameters": {
            "type": "object",
            "properties": {
                "surface": {
                    "type": "string",
                    "enum": ["conversation", "home", "inbox_cascade", "swarm", "memory", "connectors", "voice_picker", "her_computer", "made_just_now"],
                }
            },
            "required": ["surface"],
        },
    },
    {
        "name": "remember_fact",
        "description": "Save a lasting personal detail, preference, person, place, or promise for Bambu.",
        "parameters": {
            "type": "object",
            "properties": {
                "category": {"type": "string", "enum": ["people", "places", "things_you_love", "things_that_hurt", "promises"]},
                "summary": {"type": "string"},
            },
            "required": ["category", "summary"],
        },
    },
    {
        "name": "plan_self_update",
        "description": "Route an engineering or self-upgrade goal through Lauren Tan's pstack playbooks and the 10 ICM architecture invariants.",
        "parameters": {
            "type": "object",
            "properties": {"goal": {"type": "string"}},
            "required": ["goal"],
        },
    },
]

# OpenAI Realtime API tool format: {"type": "function", "name": ..., "description": ..., "parameters": ...}
SYNTHIA_REALTIME_TOOLS: list[dict[str, Any]] = [{"type": "function", **spec} for spec in RAW_TOOL_SPECS]

# OpenAI Chat Completions tool format: {"type": "function", "function": {...}}
SYNTHIA_CHAT_TOOLS: list[dict[str, Any]] = [{"type": "function", "function": spec} for spec in RAW_TOOL_SPECS]


def is_mutating_composio_tool(tool_slug: str) -> bool:
    low = tool_slug.lower()
    return any(kw in low for kw in MUTATING_TOOL_KEYWORDS)


ToolHandler = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]


def parse_tool_args(raw: str | dict[str, Any] | None) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        return {}
