"""Supplementary WebSocket liquidation streams for crypto venues whose
upstream Crocodile connector still uses a deprecated topic name.

Supported venues:
- Bybit V5 public linear / inverse: ``wss://stream.bybit.com/v5/public/{segment}``,
  topic ``allLiquidation.<symbol>`` (payload ``data`` is a list of records).
- OKX V5 public swap / futures / option: ``wss://ws.okx.com:8443/ws/v5/public``,
  channel ``liquidation-orders`` filtered client-side by ``instId``.

Errors on the supplementary stream are logged and retried with bounded backoff;
they never terminate or disrupt the primary orderbook/trade connector.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import math
import ssl
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import aiohttp
import certifi

from flowmap_server.feeds.base import ts_ns_sane
from flowmap_server.proto import events

__all__ = [
    "LiquidationSpec",
    "okx_inst_type",
    "parse_bybit_liquidation",
    "parse_okx_liquidation",
    "run_liquidation_stream",
    "supplementary_liquidation_spec",
]

logger = logging.getLogger(__name__)

_BYBIT_WS_BASE = "wss://stream.bybit.com/v5/public"
_OKX_WS_URL = "wss://ws.okx.com:8443/ws/v5/public"
_BYBIT_PING_S = 20.0
_OKX_PING_S = 25.0
_BACKOFF_INITIAL_S = 2.0
_BACKOFF_MAX_S = 60.0
_CONNECT_TIMEOUT_S = 15.0


@dataclass(frozen=True)
class LiquidationSpec:
    """Connection parameters for one supplementary liquidation topic."""

    venue: str
    url: str
    subscribe_payload: dict[str, Any]
    filter_symbol: str
    ping_interval_s: float
    ping_payload: str


def okx_inst_type(symbol: str) -> str | None:
    """Infer the OKX V5 derivative ``instType`` from an instrument id.

    Spot pairs (e.g. ``BTC-USDT``) return ``None`` because OKX only publishes
    forced liquidations for derivatives (``SWAP``, ``FUTURES``, ``OPTION``).
    """
    upper = symbol.strip().upper()
    if not upper or "-" not in upper:
        return None
    parts = upper.split("-")
    if len(parts) >= 3:
        tail = parts[-1]
        if tail == "SWAP":
            return "SWAP"
        if tail in {"C", "P"} and len(parts) >= 5:
            return "OPTION"
        if len(tail) == 6 and tail.isdigit():
            return "FUTURES"
    return None


def supplementary_liquidation_spec(
    exchange: str, segment: str, connector_symbol: str
) -> LiquidationSpec | None:
    """Return a supplementary liquidation stream spec, or ``None`` if unsupported."""
    ex = exchange.strip().lower()
    seg = segment.strip().lower()
    sym = connector_symbol.strip().upper()
    if not sym:
        return None
    if ex == "bybit" and seg in {"linear", "inverse"}:
        return LiquidationSpec(
            venue="bybit",
            url=f"{_BYBIT_WS_BASE}/{seg}",
            subscribe_payload={"op": "subscribe", "args": [f"allLiquidation.{sym}"]},
            filter_symbol=sym,
            ping_interval_s=_BYBIT_PING_S,
            ping_payload=json.dumps({"op": "ping"}),
        )
    if ex == "okx":
        inst_type = okx_inst_type(sym)
        if inst_type is None:
            return None
        return LiquidationSpec(
            venue="okx",
            url=_OKX_WS_URL,
            subscribe_payload={
                "op": "subscribe",
                "args": [{"channel": "liquidation-orders", "instType": inst_type}],
            },
            filter_symbol=sym,
            ping_interval_s=_OKX_PING_S,
            ping_payload="ping",
        )
    return None


def _finite_pos(raw: Any) -> float | None:
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) and val > 0 else None


def _ms_to_ns(raw: Any) -> int | None:
    try:
        ms = int(raw)
    except (TypeError, ValueError):
        return None
    ts_ns = ms * 1_000_000
    return ts_ns if ts_ns_sane(ts_ns, now_ns=time.time_ns()) else None


def parse_bybit_liquidation(
    payload: dict[str, Any], *, expected_symbol: str | None = None
) -> list[events.Marker]:
    """Parse a Bybit V5 ``allLiquidation.*`` JSON frame into canonical markers."""
    topic = payload.get("topic")
    if not isinstance(topic, str) or not topic.startswith("allLiquidation."):
        return []
    raw_data = payload.get("data")
    items = raw_data if isinstance(raw_data, list) else ([raw_data] if isinstance(raw_data, dict) else [])
    out: list[events.Marker] = []
    wanted = expected_symbol.upper() if expected_symbol else None
    for row in items:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("s", "")).upper()
        if wanted and sym and sym != wanted:
            continue
        price = _finite_pos(row.get("p"))
        size = _finite_pos(row.get("v"))
        now_ns = time.time_ns()
        ts_ns = _ms_to_ns(row.get("T")) or _ms_to_ns(payload.get("ts")) or now_ns
        if price is None or size is None or not ts_ns_sane(ts_ns, now_ns=now_ns):
            continue
        raw_side = str(row.get("S", "")).strip().lower()
        side = "sell" if raw_side == "sell" else ("buy" if raw_side == "buy" else "unknown")
        out.append(
            events.Marker(
                ts_ns=ts_ns,
                kind="liquidation",
                text=f"liquidation {side} {size:g} @ {price:g}",
                price=price,
                size=size,
            )
        )
    return out


def parse_okx_liquidation(
    payload: dict[str, Any], *, expected_symbol: str
) -> list[events.Marker]:
    """Parse an OKX V5 ``liquidation-orders`` JSON frame for ``expected_symbol``."""
    arg = payload.get("arg")
    if not isinstance(arg, dict) or arg.get("channel") != "liquidation-orders":
        return []
    data = payload.get("data")
    if not isinstance(data, list):
        return []
    wanted = expected_symbol.upper()
    out: list[events.Marker] = []
    for entry in data:
        if not isinstance(entry, dict):
            continue
        if str(entry.get("instId", "")).upper() != wanted:
            continue
        details = entry.get("details")
        if not isinstance(details, list):
            continue
        for detail in details:
            if not isinstance(detail, dict):
                continue
            price = _finite_pos(detail.get("bkPx"))
            size = _finite_pos(detail.get("sz"))
            now_ns = time.time_ns()
            ts_ns = _ms_to_ns(detail.get("ts")) or now_ns
            if price is None or size is None or not ts_ns_sane(ts_ns, now_ns=now_ns):
                continue
            raw_side = str(detail.get("side", "")).strip().lower()
            side = "sell" if raw_side == "sell" else ("buy" if raw_side == "buy" else "unknown")
            out.append(
                events.Marker(
                    ts_ns=ts_ns,
                    kind="liquidation",
                    text=f"liquidation {side} {size:g} @ {price:g}",
                    price=price,
                    size=size,
                )
            )
    return out


async def _heartbeat(ws: aiohttp.ClientWebSocketResponse, interval_s: float, payload: str) -> None:
    while not ws.closed:
        await asyncio.sleep(interval_s)
        if ws.closed:
            return
        await ws.send_str(payload)


async def run_liquidation_stream(
    spec: LiquidationSpec,
    emit: Callable[[events.Marker], None],
) -> None:
    """Maintain a resilient public WS subscription and forward liquidation markers."""
    ssl_ctx = ssl.create_default_context(cafile=certifi.where())
    timeout = aiohttp.ClientTimeout(total=None, sock_connect=_CONNECT_TIMEOUT_S)
    backoff = _BACKOFF_INITIAL_S
    connector = aiohttp.TCPConnector(ssl=ssl_ctx)
    async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
        while True:
            try:
                async with session.ws_connect(spec.url, heartbeat=None) as ws:
                    await ws.send_json(spec.subscribe_payload)
                    backoff = _BACKOFF_INITIAL_S
                    ping_task = asyncio.create_task(
                        _heartbeat(ws, spec.ping_interval_s, spec.ping_payload)
                    )
                    try:
                        async for msg in ws:
                            if msg.type != aiohttp.WSMsgType.TEXT:
                                if msg.type in {
                                    aiohttp.WSMsgType.CLOSED,
                                    aiohttp.WSMsgType.ERROR,
                                }:
                                    break
                                continue
                            raw = msg.data
                            if raw in {"pong", "ping"}:
                                continue
                            try:
                                parsed = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if not isinstance(parsed, dict):
                                continue
                            markers = (
                                parse_bybit_liquidation(parsed, expected_symbol=spec.filter_symbol)
                                if spec.venue == "bybit"
                                else parse_okx_liquidation(parsed, expected_symbol=spec.filter_symbol)
                            )
                            for marker in markers:
                                emit(marker)
                    finally:
                        ping_task.cancel()
                        with contextlib.suppress(asyncio.CancelledError):
                            await ping_task
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug(
                    "supplementary liquidation stream %s:%s error (%s); retrying in %.1fs",
                    spec.venue,
                    spec.filter_symbol,
                    exc,
                    backoff,
                )
            await asyncio.sleep(backoff)
            backoff = min(_BACKOFF_MAX_S, backoff * 2.0)
