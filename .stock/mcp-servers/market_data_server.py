#!/usr/bin/env python3
"""market-data: local MCP server exposing the project's market data pipelines.

Reuses the existing skill scripts so MCP callers and the slash skills share the
same data sources, symbol handling and JSON contract:

  - get_stock_data    A-share / HK / US quotes, OHLCV bars, technical
                      indicators, trend score and optional news
                      (wraps stock-analysis/references/stock_data_fetcher.py)
  - get_market_brief  A-share market snapshot: indices, breadth, sectors,
                      northbound flow, global markets, USD/CNH and news
                      (wraps market-cycle-assessment/references/market_brief.py)

Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout (same dependency-free
protocol as quant_tools_server.py). All diagnostics go to stderr.

Note: these tools fetch over the network and may take several seconds. Set
TAVILY_API_KEY / SERPAPI_KEY to enable news in get_stock_data; get_market_brief
uses public Sina/Eastmoney endpoints and needs no key.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "market-data"
SERVER_VERSION = "1.0.0"

ROOT = Path(__file__).resolve().parents[2]
FETCHER_PATH = ROOT / ".stock" / "skills" / "stock-analysis" / "references" / "stock_data_fetcher.py"
BRIEF_PATH = ROOT / ".stock" / "skills" / "market-cycle-assessment" / "references" / "market_brief.py"


class ToolInputError(ValueError):
    """Invalid tool arguments, reported back to the model as a tool error."""


def _load_module(name: str, path: Path, cache: dict[str, Any]) -> Any:
    if name in cache:
        return cache[name]
    if not path.is_file():
        raise RuntimeError(f"required script not found: {path}")
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load module from {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    cache[name] = module
    return module


_module_cache: dict[str, Any] = {}


def _fetcher() -> Any:
    return _load_module("stock_data_fetcher", FETCHER_PATH, _module_cache)


def _market_brief() -> Any:
    return _load_module("market_brief", BRIEF_PATH, _module_cache)


def _parse_codes(value: Any) -> list[str]:
    if isinstance(value, str):
        items = re.split(r"[,，\s]+", value)
    elif isinstance(value, list):
        items = [str(item) for item in value]
    else:
        raise ToolInputError("'symbols' must be a string or an array of strings")
    codes: list[str] = []
    seen: set[str] = set()
    for item in items:
        code = item.strip()
        if not code:
            continue
        key = code.upper()
        if key in seen:
            continue
        seen.add(key)
        codes.append(code)
        if len(codes) >= 20:
            break
    if not codes:
        raise ToolInputError("'symbols' must contain at least one stock code")
    return codes


def _int_arg(
    args: dict[str, Any],
    key: str,
    *,
    default: int,
    minimum: int,
    maximum: int,
) -> int:
    value = args.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int):
        raise ToolInputError(f"'{key}' must be an integer")
    if value < minimum or value > maximum:
        raise ToolInputError(f"'{key}' must be between {minimum} and {maximum}")
    return value


def _bool_arg(args: dict[str, Any], key: str, default: bool) -> bool:
    value = args.get(key, default)
    if not isinstance(value, bool):
        raise ToolInputError(f"'{key}' must be a boolean")
    return value


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------


def get_stock_data(args: dict[str, Any]) -> dict[str, Any]:
    codes = _parse_codes(args.get("symbols", args.get("stocks")))
    days = _int_arg(args, "days", default=120, minimum=10, maximum=500)
    if "include_news" in args:
        include_news = _bool_arg(args, "include_news", False)
    elif "news" in args:
        include_news = _bool_arg(args, "news", False)
    else:
        include_news = False
    fetcher = _fetcher()

    stocks: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for code in codes:
        try:
            stocks.append(fetcher.analyze_stock(code, days, fetch_news=include_news))
        except Exception as error:  # noqa: BLE001 - keep batch results usable
            errors.append(
                {
                    "code": code,
                    "error": str(error),
                    "type": type(error).__name__,
                }
            )

    return {
        "analysis_date": datetime.now().strftime("%Y-%m-%d"),
        "analysis_time": datetime.now().strftime("%H:%M:%S"),
        "days": days,
        "include_news": include_news,
        "stocks": stocks,
        "errors": errors,
        "total_requested": len(codes),
        "total_success": len(stocks),
    }


def get_market_brief(args: dict[str, Any]) -> dict[str, Any]:
    include_news = _bool_arg(args, "include_news", True)
    news_limit = _int_arg(args, "news_limit", default=20, minimum=0, maximum=80)
    brief = _market_brief()
    return brief.collect(news_limit, include_news)


# ---------------------------------------------------------------------------
# Tool registry
# ---------------------------------------------------------------------------

ToolHandler = Callable[[dict[str, Any]], dict[str, Any]]


def _tool(
    name: str,
    description: str,
    properties: dict[str, Any],
    required: list[str],
    handler: ToolHandler,
) -> dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": False,
        },
        "handler": handler,
    }


TOOLS: list[dict[str, Any]] = [
    _tool(
        "get_stock_data",
        "Fetch market data and indicators (行情与技术指标) for A-share, HK or US stocks. "
        "Accepts 600519, 000001.SZ, SH600519, 00700, HK00700, 0700.HK, AAPL. "
        "Returns realtime quote, MA/MACD/RSI/volume/bias/support indicators, trend score, "
        "recent 5 bars and data source for each symbol; optional news requires TAVILY_API_KEY "
        "or SERPAPI_KEY. Network call; may take several seconds.",
        {
            "symbols": {
                "type": "array",
                "items": {"type": "string"},
                "description": "Stock codes to analyze (1-20; a comma-separated string is also accepted).",
            },
            "days": {
                "type": "integer",
                "default": 120,
                "description": "History trading days used for indicators (10-500, default 120).",
            },
            "include_news": {
                "type": "boolean",
                "default": False,
                "description": "Search recent stock news when a search API key is configured.",
            },
        },
        ["symbols"],
        get_stock_data,
    ),
    _tool(
        "get_market_brief",
        "Fetch a one-shot A-share market snapshot (市场全景): indices, market breadth, "
        "sector performance, northbound flows, global markets, USD/CNH and optional news. "
        "Use for market-cycle or daily market review questions. Network call; may take "
        "several seconds to tens of seconds.",
        {
            "include_news": {
                "type": "boolean",
                "default": True,
                "description": "Include latest market news feed items.",
            },
            "news_limit": {
                "type": "integer",
                "default": 20,
                "description": "Maximum news items to collect (0-80, default 20).",
            },
        },
        [],
        get_market_brief,
    ),
]

_TOOLS_BY_NAME = {tool["name"]: tool for tool in TOOLS}


def _tool_listing() -> list[dict[str, Any]]:
    return [
        {
            "name": tool["name"],
            "description": tool["description"],
            "inputSchema": tool["inputSchema"],
        }
        for tool in TOOLS
    ]


def _call_tool(params: dict[str, Any]) -> dict[str, Any]:
    try:
        name = params.get("name")
        if not isinstance(name, str):
            raise ToolInputError("'name' must be a string")
        tool = _TOOLS_BY_NAME.get(name)
        if tool is None:
            raise ToolInputError(f"unknown tool '{name}'")
        arguments = params.get("arguments") or {}
        if not isinstance(arguments, dict):
            raise ToolInputError("'arguments' must be an object")
        payload = tool["handler"](arguments)
    except ToolInputError as error:
        return {
            "content": [{"type": "text", "text": f"Invalid arguments: {error}"}],
            "isError": True,
        }
    except Exception as error:  # unexpected: keep the session alive
        print(
            f"[{SERVER_NAME}] tool '{name}' failed: {error!r}",
            file=sys.stderr,
            flush=True,
        )
        return {
            "content": [{"type": "text", "text": f"Tool '{name}' failed: {error}"}],
            "isError": True,
        }
    return {
        "content": [
            {"type": "text", "text": json.dumps(payload, ensure_ascii=False, indent=2)}
        ],
        "isError": False,
    }


# ---------------------------------------------------------------------------
# JSON-RPC over stdio
# ---------------------------------------------------------------------------


def _send(message: dict[str, Any]) -> None:
    sys.stdout.write(
        json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n"
    )
    sys.stdout.flush()


def _send_error(message_id: Any, code: int, message: str) -> None:
    _send(
        {
            "jsonrpc": "2.0",
            "id": message_id,
            "error": {"code": code, "message": message},
        }
    )


def _handle(message: dict[str, Any]) -> None:
    method = message.get("method")
    message_id = message.get("id")
    is_notification = "id" not in message

    if method is None:
        return

    try:
        if method == "initialize":
            result = {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": _tool_listing()}
        elif method == "tools/call":
            params = message.get("params") or {}
            if not isinstance(params, dict):
                raise ToolInputError("'params' must be an object")
            result = _call_tool(params)
        elif is_notification:
            return
        else:
            _send_error(message_id, -32601, f"Method not found: {method}")
            return
    except Exception as error:
        if is_notification:
            return
        _send_error(message_id, -32603, f"Internal error: {error}")
        return

    if is_notification:
        return
    _send({"jsonrpc": "2.0", "id": message_id, "result": result})


def main() -> int:
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except json.JSONDecodeError as error:
            print(
                f"[{SERVER_NAME}] ignoring malformed JSON: {error}",
                file=sys.stderr,
                flush=True,
            )
            continue
        if isinstance(message, dict):
            _handle(message)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
