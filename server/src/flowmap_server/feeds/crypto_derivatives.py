"""Crypto perpetual derivatives metrics (Funding Rate, Open Interest, Basis).

On-demand, single-flight, short-TTL cached reader querying public keyless REST
endpoints across Binance USD-M, Bybit Linear, OKX Swap and Hyperliquid. Missing
fields stay ``None``; partial venue failures degrade per venue without failing
the whole response.
"""

from __future__ import annotations

import asyncio
import logging
import math
import ssl
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any

import aiohttp
import certifi

from flowmap_server.feeds.crypto import is_crypto_market, split_market
from flowmap_server.feeds.hyperliquid import HYPERLIQUID_INFO_URL, is_hyperliquid_market
from flowmap_server.feeds.multibook import is_multibook_market
from flowmap_server.feeds.option_chains import crypto_base

__all__ = [
    "DERIVATIVES_TTL_S",
    "CryptoDerivatives",
    "close_crypto_derivatives",
    "is_derivatives_eligible",
]

logger = logging.getLogger(__name__)

DERIVATIVES_TTL_S = 15.0
LOAD_WAIT_S = 8.0
_MAX_CACHE_ENTRIES = 128
_VENUE_TIMEOUT_S = 5.0
_HL_CACHE_TTL_S = 12.0

_BINANCE_PREMIUM_URL = "https://fapi.binance.com/fapi/v1/premiumIndex"
_BINANCE_OI_URL = "https://fapi.binance.com/fapi/v1/openInterest"
_BYBIT_TICKERS_URL = "https://api.bybit.com/v5/market/tickers"
_OKX_FUNDING_URL = "https://www.okx.com/api/v5/public/funding-rate"
_OKX_OI_URL = "https://www.okx.com/api/v5/public/open-interest"
_OKX_MARK_URL = "https://www.okx.com/api/v5/public/mark-price"
_OKX_INDEX_URL = "https://www.okx.com/api/v5/market/index-tickers"

_shared_session: aiohttp.ClientSession | None = None
_hl_meta_cache: tuple[float, dict[str, dict[str, Any]]] | None = None
_hl_meta_lock: asyncio.Lock | None = None

FetcherFn = Callable[[str], Awaitable[list[dict[str, Any]]]]


async def _get_session() -> aiohttp.ClientSession:
    global _shared_session
    if _shared_session is None or _shared_session.closed:
        ssl_ctx = ssl.create_default_context(cafile=certifi.where())
        connector = aiohttp.TCPConnector(ssl=ssl_ctx, limit=32)
        timeout = aiohttp.ClientTimeout(total=_VENUE_TIMEOUT_S)
        _shared_session = aiohttp.ClientSession(connector=connector, timeout=timeout)
    return _shared_session


async def close_crypto_derivatives() -> None:
    """Close the shared derivatives HTTP session at server shutdown."""
    global _shared_session, _hl_meta_cache
    _hl_meta_cache = None
    if _shared_session is not None and not _shared_session.closed:
        await _shared_session.close()
    _shared_session = None


def is_derivatives_eligible(market: str) -> bool:
    """True when ``market`` represents a crypto market that has perp derivatives."""
    low = market.strip().lower()
    if is_multibook_market(low) or is_hyperliquid_market(low):
        return True
    return is_crypto_market(low)


def _primary_venue_for(market: str) -> str:
    low = market.strip().lower()
    if is_hyperliquid_market(low):
        return "hyperliquid"
    if is_multibook_market(low):
        return "multibook"
    exchange, _ = split_market(low)
    if exchange in {"binance", "bybit", "okx"}:
        return exchange
    return "binance"


def _f(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _i(raw: Any) -> int | None:
    if raw is None or raw == "":
        return None
    try:
        val = int(float(raw))
    except (TypeError, ValueError):
        return None
    return val if val > 0 else None


def _basis_bps(mark: float | None, index: float | None) -> float | None:
    if mark is None or index is None or index <= 0:
        return None
    return round(((mark - index) / index) * 10_000.0, 2)


def _annualized_pct(funding: float | None, periods_per_day: float) -> float | None:
    if funding is None:
        return None
    return round(funding * periods_per_day * 365.0 * 100.0, 2)


def _venue_row(
    venue: str,
    *,
    status: str,
    mark: float | None = None,
    index: float | None = None,
    funding: float | None = None,
    periods_per_day: float = 3.0,
    next_funding_ms: int | None = None,
    oi_base: float | None = None,
    oi_usd: float | None = None,
) -> dict[str, Any]:
    computed_oi_usd = oi_usd
    if computed_oi_usd is None and oi_base is not None and mark is not None and mark > 0:
        computed_oi_usd = oi_base * mark
    return {
        "venue": venue,
        "status": status,
        "markPrice": mark,
        "indexPrice": index,
        "basisBps": _basis_bps(mark, index),
        "fundingRate": funding,
        "annualizedFundingPct": _annualized_pct(funding, periods_per_day),
        "nextFundingMs": next_funding_ms,
        "openInterest": oi_base,
        "openInterestUsd": computed_oi_usd,
    }


async def _fetch_json(
    session: aiohttp.ClientSession,
    method: str,
    url: str,
    *,
    params: dict[str, str] | None = None,
    json_body: dict[str, Any] | None = None,
) -> Any:
    async with session.request(method, url, params=params, json=json_body) as resp:
        if resp.status != 200:
            raise RuntimeError(f"HTTP {resp.status}")
        return await resp.json()


async def _fetch_binance(session: aiohttp.ClientSession, base: str) -> dict[str, Any]:
    sym = f"{base}USDT"
    try:
        fetched: list[Any] = list(
            await asyncio.gather(
                _fetch_json(session, "GET", _BINANCE_PREMIUM_URL, params={"symbol": sym}),
                _fetch_json(session, "GET", _BINANCE_OI_URL, params={"symbol": sym}),
                return_exceptions=True,
            )
        )
        prem_res, oi_res = fetched[0], fetched[1]
        if isinstance(prem_res, BaseException) or not isinstance(prem_res, dict):
            return _venue_row("binance", status="unreachable")
        mark = _f(prem_res.get("markPrice"))
        index = _f(prem_res.get("indexPrice"))
        funding = _f(prem_res.get("lastFundingRate"))
        next_ms = _i(prem_res.get("nextFundingTime"))
        oi_base = (
            _f(oi_res.get("openInterest"))
            if isinstance(oi_res, dict)
            else None
        )
        if mark is None and funding is None and oi_base is None:
            return _venue_row("binance", status="unlisted")
        return _venue_row(
            "binance",
            status="ok",
            mark=mark,
            index=index,
            funding=funding,
            periods_per_day=3.0,
            next_funding_ms=next_ms,
            oi_base=oi_base,
        )
    except Exception:
        return _venue_row("binance", status="unreachable")


async def _fetch_bybit(session: aiohttp.ClientSession, base: str) -> dict[str, Any]:
    sym = f"{base}USDT"
    try:
        body = await _fetch_json(
            session, "GET", _BYBIT_TICKERS_URL, params={"category": "linear", "symbol": sym}
        )
        rows = (body.get("result") or {}).get("list") if isinstance(body, dict) else None
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            return _venue_row("bybit", status="unlisted")
        row = rows[0]
        return _venue_row(
            "bybit",
            status="ok",
            mark=_f(row.get("markPrice")),
            index=_f(row.get("indexPrice")),
            funding=_f(row.get("fundingRate")),
            periods_per_day=3.0,
            next_funding_ms=_i(row.get("nextFundingTime")),
            oi_base=_f(row.get("openInterest")),
            oi_usd=_f(row.get("openInterestValue")),
        )
    except Exception:
        return _venue_row("bybit", status="unreachable")


async def _fetch_okx(session: aiohttp.ClientSession, base: str) -> dict[str, Any]:
    inst_id = f"{base}-USDT-SWAP"
    idx_id = f"{base}-USDT"
    try:
        fetched: list[Any] = list(
            await asyncio.gather(
                _fetch_json(session, "GET", _OKX_FUNDING_URL, params={"instId": inst_id}),
                _fetch_json(
                    session, "GET", _OKX_OI_URL, params={"instType": "SWAP", "instId": inst_id}
                ),
                _fetch_json(
                    session, "GET", _OKX_MARK_URL, params={"instType": "SWAP", "instId": inst_id}
                ),
                _fetch_json(session, "GET", _OKX_INDEX_URL, params={"instId": idx_id}),
                return_exceptions=True,
            )
        )
        f_res, oi_res, m_res, idx_res = fetched[0], fetched[1], fetched[2], fetched[3]

        def _first(res: Any) -> dict[str, Any]:
            if isinstance(res, dict):
                data = res.get("data")
                if isinstance(data, list) and data and isinstance(data[0], dict):
                    return data[0]
            return {}

        f_row, oi_row, m_row, idx_row = _first(f_res), _first(oi_res), _first(m_res), _first(idx_res)
        if not f_row and not oi_row and not m_row:
            return _venue_row("okx", status="unlisted")
        return _venue_row(
            "okx",
            status="ok",
            mark=_f(m_row.get("markPx")),
            index=_f(idx_row.get("idxPx")),
            funding=_f(f_row.get("fundingRate")),
            periods_per_day=3.0,
            next_funding_ms=_i(f_row.get("nextFundingTime")),
            oi_base=_f(oi_row.get("oiCcy")),
            oi_usd=_f(oi_row.get("oiUsd")),
        )
    except Exception:
        return _venue_row("okx", status="unreachable")


async def _load_hyperliquid_table(session: aiohttp.ClientSession) -> dict[str, dict[str, Any]]:
    global _hl_meta_cache, _hl_meta_lock
    now = time.monotonic()
    if _hl_meta_cache is not None and now - _hl_meta_cache[0] < _HL_CACHE_TTL_S:
        return _hl_meta_cache[1]
    if _hl_meta_lock is None:
        _hl_meta_lock = asyncio.Lock()
    async with _hl_meta_lock:
        now = time.monotonic()
        if _hl_meta_cache is not None and now - _hl_meta_cache[0] < _HL_CACHE_TTL_S:
            return _hl_meta_cache[1]
        body = await _fetch_json(
            session, "POST", HYPERLIQUID_INFO_URL, json_body={"type": "metaAndAssetCtxs"}
        )
        if not isinstance(body, list) or len(body) < 2:
            raise RuntimeError("unexpected hyperliquid metaAndAssetCtxs shape")
        meta, ctxs = body[0], body[1]
        universe = meta.get("universe") if isinstance(meta, dict) else None
        if not isinstance(universe, list) or not isinstance(ctxs, list):
            raise RuntimeError("missing hyperliquid universe/ctxs")
        table: dict[str, dict[str, Any]] = {}
        for asset, ctx in zip(universe, ctxs, strict=False):
            if isinstance(asset, dict) and isinstance(ctx, dict):
                name = str(asset.get("name", "")).upper()
                if name:
                    table[name] = ctx
        _hl_meta_cache = (time.monotonic(), table)
        return table


async def _fetch_hyperliquid(session: aiohttp.ClientSession, base: str) -> dict[str, Any]:
    try:
        table = await _load_hyperliquid_table(session)
        ctx = table.get(base)
        if ctx is None:
            return _venue_row("hyperliquid", status="unlisted")
        mark = _f(ctx.get("markPx"))
        index = _f(ctx.get("oraclePx"))
        # Hyperliquid funding is 1-hour cadence (24 periods/day).
        funding = _f(ctx.get("funding"))
        oi_base = _f(ctx.get("openInterest"))
        now_ms = int(time.time() * 1000)
        next_hour_ms = ((now_ms // 3_600_000) + 1) * 3_600_000
        return _venue_row(
            "hyperliquid",
            status="ok",
            mark=mark,
            index=index,
            funding=funding,
            periods_per_day=24.0,
            next_funding_ms=next_hour_ms,
            oi_base=oi_base,
        )
    except Exception:
        return _venue_row("hyperliquid", status="unreachable")


async def _default_fetch_all(base: str) -> list[dict[str, Any]]:
    session = await _get_session()
    results = await asyncio.gather(
        _fetch_binance(session, base),
        _fetch_bybit(session, base),
        _fetch_okx(session, base),
        _fetch_hyperliquid(session, base),
        return_exceptions=True,
    )
    venues: list[dict[str, Any]] = []
    for name, res in zip(("binance", "bybit", "okx", "hyperliquid"), results, strict=True):
        if isinstance(res, dict):
            venues.append(res)
        else:
            venues.append(_venue_row(name, status="unreachable"))
    return venues


def _summarize(venues: list[dict[str, Any]]) -> dict[str, Any]:
    ok_rows = [v for v in venues if v.get("status") == "ok"]
    # Normalize funding to 8-hour equivalent for cross-venue average (Hyperliquid is 1h -> *8).
    funding_8h_vals: list[float] = []
    ann_vals: list[float] = []
    basis_vals: list[float] = []
    oi_usd_total = 0.0
    has_oi = False
    for row in ok_rows:
        f_val = row.get("fundingRate")
        if isinstance(f_val, (int, float)) and math.isfinite(f_val):
            mult = 8.0 if row.get("venue") == "hyperliquid" else 1.0
            funding_8h_vals.append(float(f_val) * mult)
        ann = row.get("annualizedFundingPct")
        if isinstance(ann, (int, float)) and math.isfinite(ann):
            ann_vals.append(float(ann))
        basis = row.get("basisBps")
        if isinstance(basis, (int, float)) and math.isfinite(basis):
            basis_vals.append(float(basis))
        oi_usd = row.get("openInterestUsd")
        if isinstance(oi_usd, (int, float)) and math.isfinite(oi_usd) and oi_usd > 0:
            oi_usd_total += float(oi_usd)
            has_oi = True
    return {
        "avgFundingRate8h": (
            sum(funding_8h_vals) / len(funding_8h_vals) if funding_8h_vals else None
        ),
        "avgAnnualizedFundingPct": (
            round(sum(ann_vals) / len(ann_vals), 2) if ann_vals else None
        ),
        "avgBasisBps": round(sum(basis_vals) / len(basis_vals), 2) if basis_vals else None,
        "totalOpenInterestUsd": oi_usd_total if has_oi else None,
        "activeVenues": len(ok_rows),
    }


class CryptoDerivatives:
    """Single-flight TTL cache for cross-exchange crypto perpetual metrics."""

    def __init__(
        self,
        *,
        fetcher: FetcherFn | None = None,
        ttl_s: float = DERIVATIVES_TTL_S,
        now_fn: Callable[[], float] = time.monotonic,
        wall_ms_fn: Callable[[], int] | None = None,
    ) -> None:
        self._fetcher = fetcher or _default_fetch_all
        self._ttl_s = float(ttl_s)
        self._now = now_fn
        self._wall_ms = wall_ms_fn or (lambda: int(time.time() * 1000))
        self._cache: OrderedDict[str, tuple[float, int, list[dict[str, Any]]]] = OrderedDict()
        self._inflight: dict[str, asyncio.Task[list[dict[str, Any]]]] = {}

    async def snapshot(self, market: str, symbol: str) -> dict[str, Any]:
        """Return cross-exchange funding, OI and basis for ``market``/``symbol``."""
        if not is_derivatives_eligible(market):
            return {
                "status": "unsupported",
                "base": None,
                "primaryVenue": None,
                "capturedMs": self._wall_ms(),
                "stale": False,
                "venues": [],
                "aggregate": _summarize([]),
            }
        base = crypto_base(symbol)
        primary = _primary_venue_for(market)
        if not base:
            return {
                "status": "unsupported",
                "base": None,
                "primaryVenue": primary,
                "capturedMs": self._wall_ms(),
                "stale": False,
                "venues": [],
                "aggregate": _summarize([]),
            }

        now = self._now()
        cached = self._cache.get(base)
        if cached is not None and now - cached[0] < self._ttl_s:
            self._cache.move_to_end(base)
            return self._build_response(base, primary, cached[1], cached[2], stale=False)

        task = self._inflight.get(base)
        if task is None or task.done():
            task = asyncio.create_task(self._load(base))
            self._inflight[base] = task

        try:
            venues = await asyncio.wait_for(asyncio.shield(task), timeout=LOAD_WAIT_S)
        except Exception:
            if cached is not None:
                return self._build_response(base, primary, cached[1], cached[2], stale=True)
            return {
                "status": "unreachable",
                "base": base,
                "primaryVenue": primary,
                "capturedMs": self._wall_ms(),
                "stale": False,
                "venues": [],
                "aggregate": _summarize([]),
            }

        latest = self._cache.get(base)
        captured_ms = latest[1] if latest is not None else self._wall_ms()
        if any(v.get("status") == "ok" for v in venues):
            return self._build_response(base, primary, captured_ms, venues, stale=False)
        if cached is not None:
            return self._build_response(base, primary, cached[1], cached[2], stale=True)
        return self._build_response(base, primary, captured_ms, venues, stale=False)

    async def _load(self, base: str) -> list[dict[str, Any]]:
        try:
            venues = await self._fetcher(base)
            if any(v.get("status") == "ok" for v in venues):
                self._cache[base] = (self._now(), self._wall_ms(), venues)
                self._cache.move_to_end(base)
                while len(self._cache) > _MAX_CACHE_ENTRIES:
                    self._cache.popitem(last=False)
            return venues
        finally:
            self._inflight.pop(base, None)

    @staticmethod
    def _build_response(
        base: str,
        primary: str,
        captured_ms: int,
        venues: list[dict[str, Any]],
        *,
        stale: bool,
    ) -> dict[str, Any]:
        ok = any(v.get("status") == "ok" for v in venues)
        return {
            "status": "ok" if ok else "unreachable",
            "base": base,
            "primaryVenue": primary,
            "capturedMs": captured_ms,
            "stale": stale,
            "venues": venues,
            "aggregate": _summarize(venues),
        }
