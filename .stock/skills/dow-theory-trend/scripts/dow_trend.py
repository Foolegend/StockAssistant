#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""One-shot Dow Theory structural analysis for A-share indices.

Fetches daily history for one or two indices (SSE / SZSE / BSE), derives
swing highs/lows, primary trend structure, dual-index confirmation, secondary
retracement, tight-range "line" candidates and relative volume, then prints a
single compact JSON object.  No LLM, no files written.

Usage:
    python dow_trend.py --index 沪深300,中证1000 --years 5
    python dow_trend.py --index sh000001,sz399001
    python dow_trend.py --index 北证50 --years 4 --pretty

Data sources:
    1. Sina CN_MarketData daily K-line API (includes BSE)
    2. Eastmoney push2his K-line API (fallback)
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from datetime import datetime, timedelta, timezone
from statistics import fmean
from typing import Any

try:
    import requests
except ImportError:  # pragma: no cover
    print(json.dumps({"ok": False, "error": "缺少 requests，请先运行: python -m pip install requests"}, ensure_ascii=False))
    raise SystemExit(1)

CN_TZ = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"

INDEXES: dict[str, dict[str, Any]] = {
    "sh000001": {
        "code": "000001.SH", "name": "上证指数", "exchange": "上交所",
        "em_secid": "1.000001", "sina": "sh000001", "tencent": "sh000001",
        "aliases": ["上证指数", "上证综指", "沪指", "sh000001"],
    },
    "sz399001": {
        "code": "399001.SZ", "name": "深证成指", "exchange": "深交所",
        "em_secid": "0.399001", "sina": "sz399001", "tencent": "sz399001",
        "aliases": ["深证成指", "深成指", "深证综指", "sz399001"],
    },
    "sh000300": {
        "code": "000300.SH", "name": "沪深300", "exchange": "跨市场",
        "em_secid": "1.000300", "sina": "sh000300", "tencent": "sh000300",
        "aliases": ["沪深300", "hs300", "sh000300"],
    },
    "sh000905": {
        "code": "000905.SH", "name": "中证500", "exchange": "跨市场",
        "em_secid": "1.000905", "sina": "sh000905", "tencent": "sh000905",
        "aliases": ["中证500", "zz500", "sh000905"],
    },
    "sh000852": {
        "code": "000852.SH", "name": "中证1000", "exchange": "跨市场",
        "em_secid": "1.000852", "sina": "sh000852", "tencent": "sh000852",
        "aliases": ["中证1000", "zz1000", "sh000852"],
    },
    "sh000016": {
        "code": "000016.SH", "name": "上证50", "exchange": "上交所",
        "em_secid": "1.000016", "sina": "sh000016", "tencent": "sh000016",
        "aliases": ["上证50", "sh000016"],
    },
    "sh000688": {
        "code": "000688.SH", "name": "科创50", "exchange": "上交所",
        "em_secid": "1.000688", "sina": "sh000688", "tencent": "sh000688",
        "aliases": ["科创50", "kc50", "sh000688"],
    },
    "sz399006": {
        "code": "399006.SZ", "name": "创业板指", "exchange": "深交所",
        "em_secid": "0.399006", "sina": "sz399006", "tencent": "sz399006",
        "aliases": ["创业板指", "创业板", "cyb", "sz399006"],
    },
    "sz399330": {
        "code": "399330.SZ", "name": "深证100", "exchange": "深交所",
        "em_secid": "0.399330", "sina": "sz399330", "tencent": "sz399330",
        "aliases": ["深证100", "sz399330"],
    },
    "sz399303": {
        "code": "399303.SZ", "name": "国证2000", "exchange": "深交所",
        "em_secid": "0.399303", "sina": "sz399303", "tencent": "sz399303",
        "aliases": ["国证2000", "gz2000", "sz399303"],
    },
    "bj899050": {
        "code": "899050.BJ", "name": "北证50", "exchange": "北交所",
        "em_secid": "0.899050", "sina": "bj899050", "tencent": "bj899050",
        "aliases": ["北证50", "bj899050"],
    },
}

_ALIAS_MAP: dict[str, str] = {}
for _key, _meta in INDEXES.items():
    _ALIAS_MAP[_key.lower()] = _key
    _ALIAS_MAP[_meta["code"].lower()] = _key
    _ALIAS_MAP[_meta["code"].split(".")[0].lower()] = _key
    for _alias in _meta["aliases"]:
        _ALIAS_MAP[_alias.lower()] = _key


def resolve_index(token: str) -> tuple[str, dict[str, Any]]:
    key = _ALIAS_MAP.get(token.strip().lower())
    if not key:
        known = "、".join(f"{v['name']}({k})" for k, v in INDEXES.items())
        raise ValueError(f"无法识别的指数: {token!r}；可用: {known}")
    return key, INDEXES[key]


def _session() -> requests.Session:
    session = requests.Session()
    session.headers.update({"User-Agent": UA})
    return session


def _as_float(value: Any) -> float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def fetch_eastmoney(meta: dict[str, Any], start: str, end: str, timeout: float) -> list[dict[str, Any]]:
    session = _session()
    session.headers.update({"Referer": "https://quote.eastmoney.com/"})
    url = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
    params = {
        "secid": meta["em_secid"],
        "fields1": "f1,f2,f3,f4,f5,f6",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
        "klt": 101,
        "fqt": 1,
        "beg": start.replace("-", ""),
        "end": end.replace("-", ""),
    }
    last_error: Exception | None = None
    for attempt in range(2):
        try:
            response = session.get(url, params=params, timeout=timeout)
            response.raise_for_status()
            payload = response.json()
            data = payload.get("data") or {}
            rows = data.get("klines") or []
            if not rows:
                raise RuntimeError("东方财富返回空数据")
            bars = []
            for row in rows:
                parts = str(row).split(",")
                if len(parts) < 6:
                    continue
                bar = {
                    "date": parts[0][:10],
                    "open": _as_float(parts[1]),
                    "close": _as_float(parts[2]),
                    "high": _as_float(parts[3]),
                    "low": _as_float(parts[4]),
                    "volume": _as_float(parts[5]) or 0.0,
                }
                if bar["close"] is None or bar["date"] <= "":
                    continue
                bars.append(bar)
            if not bars:
                raise RuntimeError("东方财富K线解析为空")
            return bars
        except Exception as error:  # noqa: BLE001
            last_error = error
            if attempt == 0:
                time.sleep(0.6)
    raise RuntimeError(f"东方财富失败: {last_error}")


def fetch_sina(meta: dict[str, Any], years: float, timeout: float) -> list[dict[str, Any]]:
    session = _session()
    session.headers.update({"Referer": "https://finance.sina.com.cn/"})
    url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData"
    datalen = max(120, min(3000, int(years * 260) + 80))
    last_error: Exception | None = None
    for attempt in range(2):
        try:
            response = session.get(
                url,
                params={"symbol": meta["sina"], "scale": 240, "ma": "no", "datalen": datalen},
                timeout=timeout,
            )
            response.raise_for_status()
            rows = response.json()
            if not isinstance(rows, list) or not rows:
                raise RuntimeError("新浪返回空数据")
            bars = []
            for row in rows:
                if not isinstance(row, dict):
                    continue
                close = _as_float(row.get("close"))
                if close is None:
                    continue
                bars.append({
                    "date": str(row.get("day") or "")[:10],
                    "open": _as_float(row.get("open")),
                    "close": close,
                    "high": _as_float(row.get("high")),
                    "low": _as_float(row.get("low")),
                    "volume": _as_float(row.get("volume")) or 0.0,
                })
            bars = [bar for bar in bars if bar["date"]]
            if not bars:
                raise RuntimeError("新浪K线解析为空")
            return bars
        except Exception as error:  # noqa: BLE001
            last_error = error
            if attempt == 0:
                time.sleep(0.6)
    raise RuntimeError(f"新浪失败: {last_error}")


def fetch_daily(
    meta: dict[str, Any], years: float, timeout: float
) -> tuple[list[dict[str, Any]], str, list[str]]:
    today = datetime.now(CN_TZ).date()
    start = (today - timedelta(days=int(years * 365) + 60)).isoformat()
    end = today.isoformat()
    errors: list[str] = []
    try:
        bars = fetch_sina(meta, years, timeout)
        source = "新浪财经"
    except Exception as error:  # noqa: BLE001
        errors.append(str(error))
        try:
            bars = fetch_eastmoney(meta, start, end, timeout)
            source = "东方财富"
        except Exception as error2:  # noqa: BLE001
            errors.append(str(error2))
            raise RuntimeError("; ".join(errors))
    bars = [bar for bar in bars if start <= bar["date"] <= end]
    dedup: dict[str, dict[str, Any]] = {}
    for bar in bars:
        dedup[bar["date"]] = bar
    bars = [dedup[date] for date in sorted(dedup)]
    if len(bars) < 30:
        raise RuntimeError(f"日线数据不足（仅 {len(bars)} 条）")
    return bars, source, errors


def find_pivots(bars: list[dict[str, Any]], swing_pct: float) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Close-based zigzag pivots with a percentage reversal threshold."""
    closes = [bar["close"] for bar in bars]
    threshold = max(0.5, swing_pct) / 100.0
    pivots: list[dict[str, Any]] = []
    trend = 0  # 1 = rising leg, -1 = falling leg, 0 = unknown
    max_idx = min_idx = 0
    for i in range(1, len(closes)):
        price = closes[i]
        if trend == 0:
            if price > closes[max_idx]:
                max_idx = i
            if price < closes[min_idx]:
                min_idx = i
            if closes[min_idx] > 0 and price >= closes[min_idx] * (1 + threshold):
                pivots.append({
                    "date": bars[min_idx]["date"], "type": "low",
                    "price": round(closes[min_idx], 2), "_index": min_idx,
                })
                trend = 1
                max_idx = i
            elif closes[max_idx] > 0 and price <= closes[max_idx] * (1 - threshold):
                pivots.append({
                    "date": bars[max_idx]["date"], "type": "high",
                    "price": round(closes[max_idx], 2), "_index": max_idx,
                })
                trend = -1
                min_idx = i
        elif trend == 1:
            if price > closes[max_idx]:
                max_idx = i
            elif closes[max_idx] > 0 and price <= closes[max_idx] * (1 - threshold):
                pivots.append({
                    "date": bars[max_idx]["date"], "type": "high",
                    "price": round(closes[max_idx], 2), "_index": max_idx,
                })
                trend = -1
                min_idx = i
        else:
            if price < closes[min_idx]:
                min_idx = i
            elif closes[min_idx] > 0 and price >= closes[min_idx] * (1 + threshold):
                pivots.append({
                    "date": bars[min_idx]["date"], "type": "low",
                    "price": round(closes[min_idx], 2), "_index": min_idx,
                })
                trend = 1
                max_idx = i
    current_extreme = max_idx if trend >= 0 else min_idx
    state = {
        "direction": "up" if trend == 1 else "down" if trend == -1 else "unknown",
        "extreme_date": bars[current_extreme]["date"],
        "extreme_price": round(closes[current_extreme], 2),
    }
    return pivots, state


def trend_state(pivots: list[dict[str, Any]], last_close: float | None = None) -> tuple[str, dict[str, Any]]:
    highs = [pivot for pivot in pivots if pivot["type"] == "high"]
    lows = [pivot for pivot in pivots if pivot["type"] == "low"]
    evidence: dict[str, Any] = {
        "last_high": None,
        "prev_high": None,
        "last_low": None,
        "prev_low": None,
        "higher_high": None,
        "higher_low": None,
        "structure_broken": None,
    }
    if highs:
        evidence["last_high"] = {"date": highs[-1]["date"], "price": highs[-1]["price"]}
    if len(highs) >= 2:
        evidence["prev_high"] = {"date": highs[-2]["date"], "price": highs[-2]["price"]}
        evidence["higher_high"] = highs[-1]["price"] > highs[-2]["price"]
    if lows:
        evidence["last_low"] = {"date": lows[-1]["date"], "price": lows[-1]["price"]}
    if len(lows) >= 2:
        evidence["prev_low"] = {"date": lows[-2]["date"], "price": lows[-2]["price"]}
        evidence["higher_low"] = lows[-1]["price"] > lows[-2]["price"]
    if len(highs) < 2 or len(lows) < 2:
        return "insufficient", evidence
    trend = "conflicting"
    if evidence["higher_high"] and evidence["higher_low"]:
        trend = "uptrend"
    elif not evidence["higher_high"] and not evidence["higher_low"]:
        trend = "downtrend"
    if last_close is not None:
        last_low = evidence.get("last_low")
        last_high = evidence.get("last_high")
        if trend == "uptrend" and last_low and last_close < last_low["price"]:
            trend = "uptrend_broken"
            evidence["structure_broken"] = "收盘跌破前一个确认低点"
        elif trend == "downtrend" and last_high and last_close > last_high["price"]:
            trend = "downtrend_broken"
            evidence["structure_broken"] = "收盘突破前一个确认高点"
    return trend, evidence


def _mean(values: list[float]) -> float | None:
    values = [value for value in values if value is not None]
    return fmean(values) if values else None


def secondary_info(bars: list[dict[str, Any]], pivots: list[dict[str, Any]], leg_state: dict[str, Any]) -> dict[str, Any]:
    if not pivots:
        return {"regime": "unknown", "note": "摆动点不足，无法判断次级运动"}
    last = pivots[-1]
    close = bars[-1]["close"]
    days_since = len(bars) - 1 - int(last["_index"])
    prev_opposite = next(
        (pivot for pivot in reversed(pivots[:-1]) if pivot["type"] != last["type"]),
        None,
    )
    prior_leg = None
    if prev_opposite is not None:
        prior_leg = abs(last["price"] - prev_opposite["price"])
    if last["type"] == "high":
        regime = "pullback_from_high" if close < last["price"] else "at_high"
        move = last["price"] - close
    else:
        regime = "rebound_from_low" if close > last["price"] else "at_low"
        move = close - last["price"]
    retracement = None
    if prev_opposite is not None and prior_leg and prior_leg > 0 and move > 0:
        retracement = round(move / prior_leg * 100.0, 2)
    return {
        "regime": regime,
        "last_swing": {"date": last["date"], "type": last["type"], "price": last["price"]},
        "days_since_last_swing": days_since,
        "current_leg_change_pct": round((close / last["price"] - 1.0) * 100.0, 2),
        "retracement_of_prior_leg_pct": retracement,
        "retracement_reference": "1/3~2/3 仅为经验参考，不是硬阈值",
        "current_leg_direction": leg_state.get("direction"),
        "current_leg_extreme": {
            "date": leg_state.get("extreme_date"),
            "price": leg_state.get("extreme_price"),
        },
    }


def detect_line(
    bars: list[dict[str, Any]],
    max_days: int = 120,
    min_days: int = 20,
    width_pct: float = 8.0,
) -> dict[str, Any]:
    closes = [bar["close"] for bar in bars]
    n = len(closes)
    if n < min_days:
        return {"detected": False, "reason": "insufficient_bars"}
    limit = max(0.5, width_pct) / 100.0

    def box_info(start: int, end: int) -> dict[str, Any] | None:
        segment = closes[start:end]
        if len(segment) < min_days:
            return None
        high = max(segment)
        low = min(segment)
        if low <= 0:
            return None
        midpoint = (high + low) / 2.0
        width = (high - low) / midpoint if midpoint > 0 else 1.0
        if width > limit:
            return None
        return {"high": round(high, 2), "low": round(low, 2), "width_pct": round(width * 100.0, 2)}

    # First look for a prior tight box followed by a recent breakout (last 1..10 bars).
    for k in range(1, min(11, n - min_days + 1)):
        end = n - k
        for length in range(min(max_days, end), min_days - 1, -1):
            info = box_info(end - length, end)
            if not info:
                continue
            last = closes[-1]
            if last > info["high"]:
                return {
                    "detected": True,
                    "kind": "breakout_box",
                    "start": bars[end - length]["date"],
                    "end": bars[end - 1]["date"],
                    "days": length,
                    "range_high": info["high"],
                    "range_low": info["low"],
                    "width_pct": info["width_pct"],
                    "breakout": "above",
                    "days_since_box_end": k,
                }
            if last < info["low"]:
                return {
                    "detected": True,
                    "kind": "breakout_box",
                    "start": bars[end - length]["date"],
                    "end": bars[end - 1]["date"],
                    "days": length,
                    "range_high": info["high"],
                    "range_low": info["low"],
                    "width_pct": info["width_pct"],
                    "breakout": "below",
                    "days_since_box_end": k,
                }
            break  # longest valid box at this k is inside; try another k

    # Otherwise, a tight trailing range that is still in progress.
    for length in range(min(max_days, n), min_days - 1, -1):
        info = box_info(n - length, n)
        if not info:
            continue
        last = closes[-1]
        position = (last - info["low"]) / (info["high"] - info["low"]) * 100.0 if info["high"] > info["low"] else 50.0
        if position >= 80:
            state = "upper_edge"
        elif position <= 20:
            state = "lower_edge"
        else:
            state = "inside"
        return {
            "detected": True,
            "kind": "trailing_box",
            "start": bars[n - length]["date"],
            "end": bars[-1]["date"],
            "days": length,
            "range_high": info["high"],
            "range_low": info["low"],
            "width_pct": info["width_pct"],
            "breakout": "none",
            "state": state,
            "position_pct": round(position, 1),
        }
    return {"detected": False, "reason": "no_tight_range_within_threshold"}


def volume_info(bars: list[dict[str, Any]]) -> dict[str, Any]:
    volumes = [bar.get("volume") or 0.0 for bar in bars]
    avg20 = _mean(volumes[-20:])
    avg60 = _mean(volumes[-60:])
    ratio = None
    if avg20 is not None and avg60 not in (None, 0):
        ratio = round(avg20 / avg60, 2)
    if ratio is None:
        trend = "unknown"
    elif ratio > 1.15:
        trend = "expanding"
    elif ratio < 0.85:
        trend = "contracting"
    else:
        trend = "stable"
    return {"avg_20d": round(avg20, 0) if avg20 is not None else None, "avg_60d": round(avg60, 0) if avg60 is not None else None, "ratio_20d_to_60d": ratio, "trend": trend}


def stats_info(bars: list[dict[str, Any]]) -> dict[str, Any]:
    closes = [bar["close"] for bar in bars]

    def ret(days: int) -> float | None:
        if len(closes) <= days:
            return None
        previous = closes[-1 - days]
        if previous <= 0:
            return None
        return round((closes[-1] / previous - 1.0) * 100.0, 2)

    max_idx = max(range(len(closes)), key=lambda i: closes[i])
    min_idx = min(range(len(closes)), key=lambda i: closes[i])
    period_high = closes[max_idx]
    period_low = closes[min_idx]
    last = closes[-1]
    return {
        "ret_20d_pct": ret(20),
        "ret_60d_pct": ret(60),
        "ret_1y_pct": ret(250),
        "period_high": {"date": bars[max_idx]["date"], "close": round(period_high, 2)},
        "period_low": {"date": bars[min_idx]["date"], "close": round(period_low, 2)},
        "drawdown_from_period_high_pct": round((last / period_high - 1.0) * 100.0, 2) if period_high > 0 else None,
        "advance_from_period_low_pct": round((last / period_low - 1.0) * 100.0, 2) if period_low > 0 else None,
    }


def analyze_index(
    key: str,
    meta: dict[str, Any],
    bars: list[dict[str, Any]],
    source: str,
    swing_pct: float,
    line_pct: float,
    line_min_days: int,
) -> dict[str, Any]:
    pivots, leg_state = find_pivots(bars, swing_pct)
    trend, evidence = trend_state(pivots, bars[-1]["close"])
    secondary = secondary_info(bars, pivots, leg_state)
    line = detect_line(bars, max_days=120, min_days=line_min_days, width_pct=line_pct)
    volume = volume_info(bars)
    stats = stats_info(bars)
    last = bars[-1]
    prev_close = bars[-2]["close"] if len(bars) >= 2 else None
    change_pct = round((last["close"] / prev_close - 1.0) * 100.0, 2) if prev_close else None
    compact_pivots = [
        {"date": pivot["date"], "type": pivot["type"], "price": pivot["price"]}
        for pivot in pivots[-4:]
    ]
    return {
        "name": meta["name"],
        "code": meta["code"],
        "exchange": meta["exchange"],
        "source": source,
        "period": {"start": bars[0]["date"], "end": last["date"], "bars": len(bars)},
        "last": {"date": last["date"], "close": round(last["close"], 2), "change_pct": change_pct},
        "primary_trend": trend,
        "trend_evidence": evidence,
        "pivots": compact_pivots,
        "pivot_count": len(pivots),
        "current_leg": leg_state,
        "secondary": secondary,
        "line": line,
        "volume": volume,
        "stats": stats,
    }


def build_confirmation(keys: list[str], analyses: dict[str, dict[str, Any]]) -> dict[str, Any]:
    if len(keys) < 2:
        return {
            "status": "single_index",
            "indices": keys,
            "message": "仅提供一个指数，无法完成双指数确认；趋势判断置信度应下调。",
        }
    key1, key2 = keys[0], keys[1]
    state1 = analyses[key1]["primary_trend"]
    state2 = analyses[key2]["primary_trend"]
    if state1 == "uptrend" and state2 == "uptrend":
        status = "confirmed_bull"
    elif state1 == "downtrend" and state2 == "downtrend":
        status = "confirmed_bear"
    elif {state1, state2} == {"uptrend", "downtrend"}:
        status = "divergent"
    else:
        status = "not_confirmed"
    notes: list[str] = []
    overlap_pairs = [{"sh000016", "sh000300"}, {"sz399006", "sh000688"}]
    if set(keys) == {"sh000016", "sh000300"} or set(keys) == {"sz399006", "sh000688"}:
        notes.append("两个指数成分/风格高度重叠，不能视为独立晴雨表，双指数确认有效性有限。")
    if "bj899050" in keys:
        notes.append("涉及北交所：北证50历史较短、成分少、流动性与涨跌幅制度不同，不能单独代表全A基本趋势。")
    unclear = {"insufficient", "conflicting", "uptrend_broken", "downtrend_broken"}
    if not notes and (state1 in unclear or state2 in unclear):
        notes.append("至少一个指数摆动结构不足、矛盾或已被破坏，确认信号不充分。")
    return {
        "status": status,
        "indices": {key: analyses[key]["primary_trend"] for key in keys},
        "message": {
            "confirmed_bull": "两个指数结构均为上升趋势，基本趋势得到相互确认（仍为滞后确认）",
            "confirmed_bear": "两个指数结构均为下降趋势，基本趋势得到相互确认（仍为滞后确认）",
            "divergent": "两个指数趋势结构相反，未形成确认，需观察是否背离或风格分化",
            "not_confirmed": "两个指数未同步给出同向高低点结构，趋势未确认",
        }[status],
        "notes": notes,
    }


def build_signals(keys: list[str], analyses: dict[str, dict[str, Any]], confirmation: dict[str, Any]) -> list[dict[str, Any]]:
    signals: list[dict[str, Any]] = []

    def add(level: str, signal_id: str, message: str, evidence: str) -> None:
        signals.append({"level": level, "id": signal_id, "message": message, "evidence": evidence})

    for key in keys:
        item = analyses[key]
        name = item["name"]
        trend = item["primary_trend"]
        ev = item["trend_evidence"]
        if trend == "uptrend":
            add("info", "primary_uptrend", f"{name} 基本趋势结构偏多", f"更高高点={ev.get('higher_high')}，更高低点={ev.get('higher_low')}")
        elif trend == "downtrend":
            add("info", "primary_downtrend", f"{name} 基本趋势结构偏空", f"更高高点={ev.get('higher_high')}，更高低点={ev.get('higher_low')}")
        elif trend == "uptrend_broken":
            add("high", "trend_structure_broken", f"{name} 收盘跌破前一个确认低点，上升结构受损", f"前低 {ev.get('last_low')}，说明上升趋势是否结束仍需确认")
        elif trend == "downtrend_broken":
            add("high", "trend_structure_broken", f"{name} 收盘突破前一个确认高点，下降结构受损", f"前高 {ev.get('last_high')}，说明下降趋势是否结束仍需确认")
        elif trend == "conflicting":
            add("medium", "trend_conflicting", f"{name} 高低点结构矛盾，基本趋势未确认", f"更高高点={ev.get('higher_high')}，更高低点={ev.get('higher_low')}")
        secondary = item.get("secondary") or {}
        retracement = secondary.get("retracement_of_prior_leg_pct")
        if retracement is not None:
            if 33.0 <= retracement <= 67.0:
                add("info", "secondary_retracement_reference", f"{name} 当前反向运动回撤处于约1/3~2/3参考带", f"回撤 {retracement:.2f}%，距上次摆动 {secondary.get('days_since_last_swing')} 个交易日")
            elif retracement > 67.0:
                add("medium", "secondary_retracement_deep", f"{name} 反向回撤超过前一段的2/3，需警惕趋势结构变化", f"回撤 {retracement:.2f}%")
        line = item.get("line") or {}
        if line.get("detected"):
            if line.get("breakout") == "above":
                add("medium", "line_breakout_above", f"{name} 横盘区间向上突破", f"区间 {line.get('range_low')}~{line.get('range_high')}，持续 {line.get('days')} 个交易日，突破 {line.get('days_since_box_end')} 日")
            elif line.get("breakout") == "below":
                add("medium", "line_breakout_below", f"{name} 横盘区间向下跌破", f"区间 {line.get('range_low')}~{line.get('range_high')}，持续 {line.get('days')} 个交易日，跌破 {line.get('days_since_box_end')} 日")
            elif line.get("kind") == "trailing_box":
                add("info", "line_in_progress", f"{name} 处于窄幅横盘区间内，尚未突破", f"区间 {line.get('range_low')}~{line.get('range_high')}，宽度 {line.get('width_pct')}%，位置 {line.get('position_pct')}%")
        volume = item.get("volume") or {}
        if volume.get("trend") == "expanding":
            add("info", "volume_expanding", f"{name} 近期成交量相对放大", f"20日均量/60日均量={volume.get('ratio_20d_to_60d')}")
        elif volume.get("trend") == "contracting":
            add("info", "volume_contracting", f"{name} 近期成交量相对萎缩", f"20日均量/60日均量={volume.get('ratio_20d_to_60d')}")

    status = confirmation.get("status")
    if status == "confirmed_bull":
        add("info", "dual_index_confirmed_bull", "双指数结构共同确认上升趋势", str(confirmation.get("indices")))
    elif status == "confirmed_bear":
        add("info", "dual_index_confirmed_bear", "双指数结构共同确认下降趋势", str(confirmation.get("indices")))
    elif status == "divergent":
        add("medium", "dual_index_divergent", "两个指数趋势结构相反，存在背离或风格分化", str(confirmation.get("indices")))
    elif status == "not_confirmed":
        add("medium", "dual_index_not_confirmed", "两个指数未形成同向确认", str(confirmation.get("indices")))
    elif status == "single_index":
        add("info", "single_index_only", "仅分析一个指数，缺少双指数确认", "提供配对指数可提高置信度")
    return signals


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass

    parser = argparse.ArgumentParser(description="道氏理论结构分析（A股指数）")
    parser.add_argument("--index", required=True, help="单个或两个指数，逗号分隔，例如 沪深300,中证1000")
    parser.add_argument("--years", type=float, default=5.0, help="回溯年数（默认 5，范围 1~10）")
    parser.add_argument("--swing-pct", type=float, default=10.0, help="摆动点反转阈值百分比（默认 10）")
    parser.add_argument("--line-pct", type=float, default=8.0, help="横盘区间最大宽度百分比（默认 8）")
    parser.add_argument("--line-min-days", type=int, default=20, help="横盘区间最少交易日（默认 20）")
    parser.add_argument("--timeout", type=float, default=10.0, help="单次请求超时秒数（默认 10）")
    parser.add_argument("--pretty", action="store_true", help="输出缩进 JSON（默认紧凑单行）")
    args = parser.parse_args(argv)

    try:
        tokens = [token.strip() for token in args.index.replace("，", ",").split(",") if token.strip()]
        if not tokens:
            raise ValueError("至少提供一个指数")
        if len(tokens) > 2:
            raise ValueError("当前脚本最多支持两个指数（用于双指数确认）")
        resolved = [resolve_index(token) for token in tokens]
        keys = [key for key, _ in resolved]
        if len(set(keys)) != len(keys):
            raise ValueError("观察指数与确认指数不能是同一个，请提供两个不同指数")
        years = max(1.0, min(10.0, float(args.years)))
        swing_pct = max(1.0, min(30.0, float(args.swing_pct)))
        line_pct = max(1.0, min(30.0, float(args.line_pct)))
        line_min_days = max(10, min(120, int(args.line_min_days)))

        analyses: dict[str, dict[str, Any]] = {}
        notes: list[str] = []
        for key, meta in resolved:
            bars, source, errors = fetch_daily(meta, years, args.timeout)
            if errors:
                notes.append(f"{meta['name']} 取数降级: {'; '.join(errors)}")
            analyses[key] = analyze_index(key, meta, bars, source, swing_pct, line_pct, line_min_days)
            history_years = 0.0
            if analyses[key]["period"]["bars"] > 0:
                first = datetime.strptime(analyses[key]["period"]["start"], "%Y-%m-%d").date()
                last_d = datetime.strptime(analyses[key]["period"]["end"], "%Y-%m-%d").date()
                history_years = round((last_d - first).days / 365.25, 2)
            if history_years and history_years < max(2.0, years * 0.6):
                notes.append(f"{meta['name']} 实际历史仅 {history_years} 年，长周期基本趋势判断置信度下降。")
            if meta["exchange"] == "北交所":
                notes.append("北交所数据：样本少、流动性分层、30%涨跌幅限制，历史与制度差异需纳入判断。")
            if key in {"sh000688"}:
                notes.append(f"{meta['name']} 发布历史相对较短，长周期判断需谨慎。")

        confirmation = build_confirmation(keys, analyses)
        signals = build_signals(keys, analyses, confirmation)
        overall_period = {
            "requested_years": years,
            "swing_pct": swing_pct,
            "line_pct": line_pct,
            "line_min_days": line_min_days,
        }
        result = {
            "as_of": datetime.now(CN_TZ).date().isoformat(),
            "params": overall_period,
            "indices": analyses,
            "confirmation": confirmation,
            "signals": signals,
            "notes": notes + ["摆动点基于收盘价百分比反转；阈值 swing_pct 变化可能改变高低点与趋势状态。"],
            "disclaimer": "本输出为基于公开指数日线的道氏理论结构计算与问题提示，不构成投资建议；确认信号存在滞后，规则阈值需结合市场环境判断。",
        }
        print(json.dumps(result, ensure_ascii=False, indent=2 if args.pretty else None, separators=None if args.pretty else (",", ":")))
        return 0
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": f"{type(error).__name__}: {error}"}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
