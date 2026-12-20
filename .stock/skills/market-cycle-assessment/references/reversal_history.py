#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""长期历史位置与趋势图：给「转势顶底确认」提供历史对比基准。

只取指数月度历史（东方财富，全历史），输出：
  - 最新点位在所选区间 / 全历史中的分位、回撤、距均线、月度 RSI、区间收益
  - 月度成交额分位（若接口返回）
  - 可选指数市盈率历史（akshare 乐咕乐股；缺失时跳过并记 errors）
  - 收盘价锯齿拐点（默认 25% 反向阈值）与当前所处波段
  - 一张长期走势图 PNG（价格 + 拐点；有 PE 则附 PE 面板，否则附成交额面板）

用法：
    python reversal_history.py
    python reversal_history.py --index 上证指数,沪深300 --years 20
    python reversal_history.py --index 上证指数 --years 0 --no-chart

只打印一个 JSON 到 stdout；图表写到 --out-dir（默认 out/market-cycle）。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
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
        "name": "上证指数", "secid": "1.000001", "pe": ("market", "上证"),
        "aliases": ["上证指数", "上证综指", "沪指", "sh000001", "000001"],
    },
    "sz399001": {
        "name": "深证成指", "secid": "0.399001", "pe": ("market", "深证"),
        "aliases": ["深证成指", "深证综指", "深成指", "sz399001", "399001"],
    },
    "sh000300": {
        "name": "沪深300", "secid": "1.000300", "pe": ("index", "沪深300"),
        "aliases": ["沪深300", "hs300", "sh000300", "000300"],
    },
    "sh000905": {
        "name": "中证500", "secid": "1.000905", "pe": ("index", "中证500"),
        "aliases": ["中证500", "zz500", "sh000905", "000905"],
    },
    "sh000852": {
        "name": "中证1000", "secid": "1.000852", "pe": ("index", "中证1000"),
        "aliases": ["中证1000", "zz1000", "sh000852", "000852"],
    },
    "sh000016": {
        "name": "上证50", "secid": "1.000016", "pe": ("index", "上证50"),
        "aliases": ["上证50", "sh000016", "000016"],
    },
    "sz399006": {
        "name": "创业板指", "secid": "0.399006", "pe": ("market", "创业板"),
        "aliases": ["创业板指", "创业板", "cyb", "sz399006", "399006"],
    },
    "sh000688": {
        "name": "科创50", "secid": "1.000688", "pe": None,
        "aliases": ["科创50", "kc50", "sh000688", "000688"],
    },
    "sz399303": {
        "name": "国证2000", "secid": "0.399303", "pe": None,
        "aliases": ["国证2000", "gz2000", "sz399303", "399303"],
    },
}

_ALIAS_MAP: dict[str, str] = {}
for _key, _meta in INDEXES.items():
    _ALIAS_MAP[_key.lower()] = _key
    for _a in _meta["aliases"]:
        _ALIAS_MAP[_a.lower()] = _key


def resolve_index(token: str) -> tuple[str, dict[str, Any]]:
    key = _ALIAS_MAP.get(token.strip().lower())
    if not key:
        known = "、".join(f"{m['name']}({k})" for k, m in INDEXES.items())
        raise SystemExit(f"无法识别的指数: {token!r}；可用: {known}")
    return key, INDEXES[key]


def _as_float(value: Any) -> float | None:
    try:
        if value is None or value == "" or value == "-":
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


def _session() -> requests.Session:
    session = requests.Session()
    session.headers.update({"User-Agent": UA})
    return session


def fetch_monthly(meta: dict[str, Any], timeout: float, key: str) -> tuple[list[dict[str, Any]], str]:
    """指数月度 K 线（全历史）：东方财富月度直连 → akshare 新浪日线重采样。"""
    session = _session()
    url = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
    params = {
        "secid": meta["secid"],
        "klt": "103",  # 月线
        "fqt": "1",
        "lmt": "10000",
        "end": "20500101",
        "fields1": "f1,f2,f3,f4,f5,f6",
        "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
    }
    last_error: Exception | None = None
    for attempt in range(2):
        try:
            response = session.get(url, params=params, timeout=timeout)
            response.raise_for_status()
            payload = response.json()
            rows = (payload.get("data") or {}).get("klines") or []
            if not rows:
                raise RuntimeError("东方财富返回空月度数据")
            bars: list[dict[str, Any]] = []
            for row in rows:
                parts = str(row).split(",")
                if len(parts) < 7:
                    continue
                close = _as_float(parts[2])
                if close is None:
                    continue
                bars.append({
                    "date": parts[0][:10],
                    "open": _as_float(parts[1]),
                    "close": close,
                    "high": _as_float(parts[3]),
                    "low": _as_float(parts[4]),
                    "volume": _as_float(parts[5]) or 0.0,
                    "amount": _as_float(parts[6]) or 0.0,
                    "monthly_pct": _as_float(parts[8]),
                })
            if not bars:
                raise RuntimeError("东方财富月度数据解析为空")
            bars.sort(key=lambda b: b["date"])
            return bars, "东方财富"
        except Exception as error:  # noqa: BLE001
            last_error = error
            if attempt == 0:
                time.sleep(0.4)

    # 降级：akshare 新浪日线（全历史）重采样为月线
    try:
        import akshare as ak  # noqa: PLC0415
        df = ak.stock_zh_index_daily(symbol=key)
        if df is None or df.empty:
            raise RuntimeError("新浪返回空日线数据")
        daily: list[dict[str, Any]] = []
        for _, row in df.iterrows():
            raw_date = str(row.get("date"))[:10]
            close = _as_float(row.get("close"))
            if not raw_date or close is None:
                continue
            daily.append({
                "date": raw_date,
                "open": _as_float(row.get("open")),
                "high": _as_float(row.get("high")),
                "low": _as_float(row.get("low")),
                "close": close,
                "volume": _as_float(row.get("volume")) or 0.0,
            })
        daily.sort(key=lambda b: b["date"])
        monthly: dict[str, dict[str, Any]] = {}
        for bar in daily:
            ym = bar["date"][:7]
            if ym in monthly:
                monthly[ym]["high"] = max(monthly[ym]["high"], bar["high"] or bar["close"])
                monthly[ym]["low"] = min(monthly[ym]["low"], bar["low"] or bar["close"])
                monthly[ym]["volume"] += bar["volume"]
            else:
                monthly[ym] = {
                    "date": bar["date"],
                    "open": bar["open"] or bar["close"],
                    "high": bar["high"] or bar["close"],
                    "low": bar["low"] or bar["close"],
                    "close": bar["close"],
                    "volume": bar["volume"],
                    "amount": 0.0,
                }
            monthly[ym]["close"] = bar["close"]
            monthly[ym]["date"] = bar["date"]
        bars = []
        prev_month_close = None
        for ym in sorted(monthly):
            item = monthly[ym]
            monthly_pct = None
            if prev_month_close:
                monthly_pct = round((item["close"] / prev_month_close - 1) * 100, 2)
            prev_month_close = item["close"]
            bars.append({
                "date": item["date"],
                "open": item["open"],
                "close": item["close"],
                "high": item["high"],
                "low": item["low"],
                "volume": item["volume"],
                "amount": item["amount"],
                "monthly_pct": monthly_pct,
            })
        if not bars:
            raise RuntimeError("新浪日线重采样为空")
        return bars, "新浪财经(akshare)"
    except Exception as error:  # noqa: BLE001
        raise RuntimeError(f"东方财富失败: {last_error}; 新浪降级失败: {error}")


def fetch_pe(pe_spec: tuple[str, str] | None, timeout: float) -> tuple[dict[str, Any] | None, list[str]]:
    """可选：乐咕乐股指数/市场市盈率历史（月频），失败返回 None。"""
    errors: list[str] = []
    if not pe_spec:
        return None, errors
    kind, symbol = pe_spec
    try:
        import akshare as ak  # noqa: PLC0415
    except Exception as error:  # noqa: BLE001
        return None, [f"未安装 akshare，跳过市盈率历史: {error}"]
    try:
        if kind == "index":
            df = ak.stock_index_pe_lg(symbol=symbol)
            column = "滚动市盈率"
            if df is None or df.empty or column not in df.columns:
                column = "静态市盈率"
            if df is None or df.empty or column not in df.columns:
                raise RuntimeError("指数市盈率字段缺失")
        else:
            df = ak.stock_market_pe_lg(symbol=symbol)
            column = "平均市盈率"
            if df is None or df.empty or column not in df.columns:
                raise RuntimeError("市场市盈率字段缺失")
        records = []
        for _, row in df.iterrows():
            raw_date = row.get("日期")
            value = _as_float(row.get(column))
            if raw_date is None or value is None:
                continue
            if hasattr(raw_date, "isoformat"):
                stamp = raw_date.isoformat()[:10]
            else:
                stamp = str(raw_date)[:10]
            records.append({"date": stamp, "value": value})
        records.sort(key=lambda r: r["date"])
        if not records:
            raise RuntimeError("市盈率历史为空")
        latest = records[-1]
        values = [r["value"] for r in records]
        low = min(records, key=lambda r: r["value"])
        high = max(records, key=lambda r: r["value"])
        return {
            "metric": f"{symbol} {column}",
            "source": "akshare 乐咕乐股",
            "period": {"start": records[0]["date"], "end": latest["date"], "points": len(records)},
            "latest": latest,
            "percentile": round(100.0 * sum(v <= latest["value"] for v in values) / len(values), 1),
            "median": round(sorted(values)[len(values) // 2], 2),
            "low": low,
            "high": high,
            "records": records,
        }, errors
    except Exception as error:  # noqa: BLE001
        errors.append(f"{symbol} 市盈率历史获取失败: {error}")
        return None, errors


def percentile_rank(value: float, values: list[float]) -> float | None:
    if not values:
        return None
    return round(100.0 * sum(1 for x in values if x <= value) / len(values), 1)


def compute_rsi(closes: list[float], period: int = 14) -> float | None:
    if len(closes) <= period:
        return None
    deltas = [closes[i] - closes[i - 1] for i in range(len(closes) - period, len(closes))]
    gains = sum(d for d in deltas if d > 0) / period
    losses = sum(-d for d in deltas if d < 0) / period
    if losses == 0:
        return 100.0
    rs = gains / losses
    return round(100.0 - 100.0 / (1.0 + rs), 1)


def find_pivots(bars: list[dict[str, Any]], swing_pct: float) -> list[dict[str, Any]]:
    """收盘价锯齿拐点：反向幅度达到阈值即确认前一个极值。"""
    closes = [bar["close"] for bar in bars]
    threshold = max(1.0, swing_pct) / 100.0
    pivots: list[dict[str, Any]] = []
    trend = 0
    max_idx = min_idx = 0
    for i in range(1, len(closes)):
        price = closes[i]
        if trend == 0:
            if price > closes[max_idx]:
                max_idx = i
            if price < closes[min_idx]:
                min_idx = i
            if closes[min_idx] > 0 and price >= closes[min_idx] * (1 + threshold):
                pivots.append({"date": bars[min_idx]["date"], "type": "low",
                               "price": round(closes[min_idx], 2), "_idx": min_idx})
                trend = 1
                max_idx = i
            elif closes[max_idx] > 0 and price <= closes[max_idx] * (1 - threshold):
                pivots.append({"date": bars[max_idx]["date"], "type": "high",
                               "price": round(closes[max_idx], 2), "_idx": max_idx})
                trend = -1
                min_idx = i
        elif trend == 1:
            if price > closes[max_idx]:
                max_idx = i
            elif closes[max_idx] > 0 and price <= closes[max_idx] * (1 - threshold):
                pivots.append({"date": bars[max_idx]["date"], "type": "high",
                               "price": round(closes[max_idx], 2), "_idx": max_idx})
                trend = -1
                min_idx = i
        else:
            if price < closes[min_idx]:
                min_idx = i
            elif closes[min_idx] > 0 and price >= closes[min_idx] * (1 + threshold):
                pivots.append({"date": bars[min_idx]["date"], "type": "low",
                               "price": round(closes[min_idx], 2), "_idx": min_idx})
                trend = 1
                max_idx = i

    current_idx = max_idx if trend >= 0 else min_idx
    out: list[dict[str, Any]] = []
    prev: dict[str, Any] | None = None
    for pivot in pivots:
        item = {k: v for k, v in pivot.items() if k != "_idx"}
        if prev:
            item["change_from_prev_pct"] = round((pivot["price"] / prev["price"] - 1) * 100, 1)
        out.append(item)
        prev = pivot
    # 未确认的当前波段终点
    current = {
        "date": bars[current_idx]["date"],
        "type": "high" if trend >= 0 else "low" if trend == -1 else "unknown",
        "price": round(closes[current_idx], 2),
        "confirmed": False,
    }
    out.append(current)
    return out


def analyze(meta: dict[str, Any], full_bars: list[dict[str, Any]], years: float,
            zigzag_pct: float) -> dict[str, Any]:
    today = datetime.now(CN_TZ).date()
    if years and years > 0:
        cutoff = (today - timedelta(days=int(years * 365.25))).isoformat()
        bars = [b for b in full_bars if b["date"] >= cutoff]
    else:
        bars = list(full_bars)
    if len(bars) < 12:
        raise RuntimeError(f"区间内月度数据不足（{len(bars)} 个月）")

    closes = [b["close"] for b in bars]
    all_closes = [b["close"] for b in full_bars]
    latest = bars[-1]
    close = closes[-1]
    partial = latest["date"][:7] == today.isoformat()[:7]

    window_high = max(bars, key=lambda b: b["close"])
    window_low = min(bars, key=lambda b: b["close"])
    all_high = max(full_bars, key=lambda b: b["close"])
    all_low = min(full_bars, key=lambda b: b["close"])

    def mean_last(n: int) -> float | None:
        if len(closes) < n:
            return None
        return round(sum(closes[-n:]) / n, 2)

    def ret(months: int) -> float | None:
        if len(closes) <= months or closes[-1 - months] == 0:
            return None
        return round((close / closes[-1 - months] - 1) * 100, 1)

    amounts = [b["amount"] for b in bars if b["amount"] > 0]
    all_amounts = [b["amount"] for b in full_bars if b["amount"] > 0]
    amount_pct = None
    amount_pct_all = None
    if latest["amount"] > 0 and amounts:
        # 当前月未走完时，用上月成交额参与分位，避免半截月误导
        basis = bars[-2]["amount"] if partial and len(bars) >= 2 else latest["amount"]
        amount_pct = percentile_rank(basis, amounts)
        amount_pct_all = percentile_rank(basis, all_amounts)

    pivots = find_pivots(bars, zigzag_pct)
    last_pivot = pivots[-2] if len(pivots) >= 2 else (pivots[0] if pivots else None)
    current_leg = None
    if last_pivot:
        months = 0
        try:
            d1 = datetime.strptime(last_pivot["date"], "%Y-%m-%d").date()
            d2 = datetime.strptime(latest["date"], "%Y-%m-%d").date()
            months = (d2.year - d1.year) * 12 + (d2.month - d1.month)
        except ValueError:
            pass
        current_leg = {
            "from_date": last_pivot["date"],
            "from_type": last_pivot["type"],
            "from_price": last_pivot["price"],
            "change_pct": round((close / last_pivot["price"] - 1) * 100, 1),
            "months": months,
        }

    notes: list[str] = []
    if partial:
        notes.append("最新月为当月未完成数据，成交额分位已改用上月完整月计算。")
    notes.append("成交额为名义值，长期有扩张趋势，历史分位偏高是结构性因素，宜结合近 3~5 年变化看。")
    notes.append("拐点为月收盘价反向阈值（zigzag）确认，最新一个极值未确认，可能随行情变化。")

    return {
        "key": meta.get("key"),
        "name": meta["name"],
        "source": "东方财富",
        "period": {
            "start": bars[0]["date"],
            "end": latest["date"],
            "months": len(bars),
            "full_start": full_bars[0]["date"],
            "full_months": len(full_bars),
            "years_requested": years if years and years > 0 else "all",
        },
        "latest": {
            "date": latest["date"],
            "close": round(close, 2),
            "monthly_pct": latest.get("monthly_pct"),
            "partial_month": partial,
        },
        "stats": {
            "close_percentile_window": percentile_rank(close, closes),
            "close_percentile_all": percentile_rank(close, all_closes),
            "drawdown_from_window_high_pct": round((close / window_high["close"] - 1) * 100, 1),
            "drawdown_from_all_high_pct": round((close / all_high["close"] - 1) * 100, 1),
            "window_high": {"date": window_high["date"], "close": round(window_high["close"], 2)},
            "window_low": {"date": window_low["date"], "close": round(window_low["close"], 2)},
            "all_high": {"date": all_high["date"], "close": round(all_high["close"], 2)},
            "all_low": {"date": all_low["date"], "close": round(all_low["close"], 2)},
            "returns_pct": {"1y": ret(12), "3y": ret(36), "5y": ret(60)},
            "ma": {"ma12": mean_last(12), "ma36": mean_last(36), "ma60": mean_last(60)},
            "monthly_rsi14": compute_rsi(closes, 14),
            "amount_percentile_window": amount_pct,
            "amount_percentile_all": amount_pct_all,
        },
        "pivots": pivots,
        "current_leg": current_leg,
        "notes": notes,
        "_series": {
            "dates": [b["date"] for b in bars],
            "closes": closes,
            "amounts": [b["amount"] for b in bars],
            "volumes": [b.get("volume", 0.0) for b in bars],
        },
    }


def _setup_cjk_font():
    import matplotlib.pyplot as plt
    from matplotlib import font_manager
    candidates = [
        "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Zen Hei",
        "Microsoft YaHei", "SimHei", "Droid Sans Fallback",
    ]
    available = {f.name for f in font_manager.fontManager.ttflist}
    for name in candidates:
        if name in available:
            plt.rcParams["font.sans-serif"] = [name]
            plt.rcParams["font.family"] = "sans-serif"
            plt.rcParams["axes.unicode_minus"] = False
            return name
    plt.rcParams["axes.unicode_minus"] = False
    return None


def render_chart(analysis: dict[str, Any], pe: dict[str, Any] | None,
                 out_dir: Path, log_scale: bool, font_name: str | None) -> dict[str, Any]:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.dates as mdates
    import matplotlib.pyplot as plt
    from matplotlib.ticker import FuncFormatter

    series = analysis.pop("_series")
    dates = [datetime.strptime(d, "%Y-%m-%d").date() for d in series["dates"]]
    closes = series["closes"]
    name = analysis["name"]

    has_pe = bool(pe and pe.get("records"))
    has_amount = any(a > 0 for a in series["amounts"])
    has_volume = any(v > 0 for v in series["volumes"])
    nrows = 2 if (has_pe or has_amount or has_volume) else 1
    height_ratios = [3, 1.3] if nrows == 2 else [1]
    fig, axes = plt.subplots(nrows=nrows, ncols=1, figsize=(15, 8.4), dpi=120,
                             sharex=True, gridspec_kw={"height_ratios": height_ratios})
    ax = axes[0] if nrows > 1 else axes
    ax.plot(dates, closes, color="#c0392b", linewidth=1.5, label=f"{name} 月度收盘")
    ax.fill_between(dates, closes, color="#c0392b", alpha=0.10)

    # 拐点标注
    highlighted = 0
    for pivot in analysis.get("pivots", []):
        try:
            d = datetime.strptime(pivot["date"], "%Y-%m-%d").date()
        except ValueError:
            continue
        color = "#d62728" if pivot["type"] == "high" else "#1f6f43"
        marker = "v" if pivot["type"] == "high" else "^"
        ax.scatter([d], [pivot["price"]], s=34, color=color, marker=marker, zorder=5,
                   edgecolors="white", linewidths=0.6)
        offset = (0, 9) if pivot["type"] == "high" else (0, -15)
        ax.annotate(
            f"{pivot['date'][:7]}\n{pivot['price']:,.0f}",
            xy=(d, pivot["price"]), xytext=offset, textcoords="offset points",
            ha="center", va="bottom" if pivot["type"] == "high" else "top",
            fontsize=7.2, color=color, zorder=6,
        )
        highlighted += 1

    if log_scale:
        ax.set_yscale("log")
        ax.set_ylim(bottom=max(1e-6, min(closes) * 0.72))
    else:
        ax.set_ylim(bottom=max(0, min(closes) * 0.85), top=max(closes) * 1.18)
    ax.set_ylabel("收盘点位（点）")
    ax.grid(True, color="#dcdcdc", linewidth=0.6)
    ax.set_title(
        f"{name} 长期月度走势与历史拐点（{analysis['period']['start']} ~ {analysis['period']['end']}，"
        f"共 {analysis['period']['months']} 个月）",
        fontsize=13, pad=10,
    )

    if nrows == 2:
        ax2 = axes[1]
        if has_pe:
            pe_map = {r["date"][:7]: r["value"] for r in pe["records"]}
            px, py = [], []
            for d in dates:
                ym = d.isoformat()[:7]
                if ym in pe_map:
                    px.append(d)
                    py.append(pe_map[ym])
            ax2.plot(px, py, color="#2c6fbb", linewidth=1.2, label=pe["metric"])
            if pe.get("median") is not None:
                ax2.axhline(pe["median"], color="#888888", linestyle="--", linewidth=0.9,
                            label=f"历史中位数 {pe['median']:.2f}")
            ax2.set_ylabel("市盈率（倍）")
            ax2.legend(loc="upper right", fontsize=8.5, framealpha=0.9)
        elif has_amount:
            amounts_yi = [a / 1e8 if a else 0 for a in series["amounts"]]
            ax2.bar(dates, amounts_yi, width=22, color="#7f8c8d", alpha=0.75,
                    label="月度成交额（亿元）")
            ax2.set_ylabel("成交额（亿元）")
            ax2.yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:,.0f}"))
            ax2.legend(loc="upper right", fontsize=8.5, framealpha=0.9)
        elif has_volume:
            ax2.bar(dates, series["volumes"], width=22, color="#7f8c8d", alpha=0.75,
                    label="月度成交量")
            ax2.set_ylabel("成交量")
            ax2.yaxis.set_major_formatter(FuncFormatter(lambda v, _: f"{v:,.0f}"))
            ax2.legend(loc="upper right", fontsize=8.5, framealpha=0.9)
        ax2.grid(True, color="#dcdcdc", linewidth=0.6)
        ax2.set_xlabel("年份")
        locator = mdates.YearLocator(2)
        ax2.xaxis.set_major_locator(locator)
        ax2.xaxis.set_major_formatter(mdates.DateFormatter("%Y"))
        ax2.set_xlim(dates[0], dates[-1])
    else:
        ax.set_xlabel("年份")
        locator = mdates.YearLocator(2)
        ax.xaxis.set_major_locator(locator)
        ax.xaxis.set_major_formatter(mdates.DateFormatter("%Y"))
        ax.set_xlim(dates[0], dates[-1])

    fig.tight_layout()
    out_dir.mkdir(parents=True, exist_ok=True)
    filename = f"{analysis['key']}_{name}_长期走势图.png"
    path = out_dir / filename
    fig.savefig(path, bbox_inches="tight")
    plt.close(fig)
    try:
        display = path.as_posix()
    except Exception:  # noqa: BLE001
        display = str(path)
    return {
        "file": display,
        "points": len(dates),
        "pivots_annotated": highlighted,
        "lower_panel": "pe" if has_pe else "amount" if has_amount else "volume" if has_volume else "none",
        "cjk_font": font_name,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="指数长期历史位置与走势图")
    parser.add_argument("--index", default="上证指数,沪深300", help="指数，逗号分隔（默认 上证指数,沪深300）")
    parser.add_argument("--years", type=float, default=20.0, help="回溯年数，0=全部历史（默认 20）")
    parser.add_argument("--zigzag", type=float, default=25.0, help="拐点反向阈值百分比（默认 25）")
    parser.add_argument("--out-dir", default="out/market-cycle", help="图表输出目录（默认 out/market-cycle）")
    parser.add_argument("--no-chart", action="store_true", help="只输出 JSON，不生成图表")
    parser.add_argument("--log", action="store_true", help="价格纵轴使用对数坐标")
    parser.add_argument("--timeout", type=float, default=15.0)
    parser.add_argument("--pretty", action="store_true")
    args = parser.parse_args(argv)

    tokens = [t.strip() for t in args.index.replace("，", ",").split(",") if t.strip()]
    results: dict[str, Any] = {}
    charts: list[dict[str, Any]] = []
    errors: list[str] = []
    font_name = None
    chart_available = True
    if not args.no_chart:
        try:
            font_name = _setup_cjk_font()
        except Exception as error:  # noqa: BLE001
            chart_available = False
            errors.append(f"matplotlib 不可用，已跳过图表（可加 --no-chart）: {error}")

    for token in tokens:
        key, meta = resolve_index(token)
        try:
            full_bars, source = fetch_monthly(meta, args.timeout, key)
            analysis = analyze({**meta, "key": key}, full_bars, args.years, args.zigzag)
            analysis["source"] = source
            pe, pe_errors = fetch_pe(meta.get("pe"), args.timeout)
            errors.extend(f"{meta['name']}: {e}" for e in pe_errors)
            if not args.no_chart and chart_available:
                try:
                    chart = render_chart(analysis, pe, Path(args.out_dir), args.log, font_name)
                    charts.append(chart)
                    analysis["chart"] = chart["file"]
                except Exception as error:  # noqa: BLE001
                    analysis.pop("_series", None)
                    errors.append(f"{meta['name']} 图表生成失败: {error}")
            else:
                analysis.pop("_series", None)
            if pe:
                pe = {k: v for k, v in pe.items() if k != "records"}
            analysis["valuation_pe"] = pe
            results[key] = analysis
        except Exception as error:  # noqa: BLE001
            errors.append(f"{meta['name']}: {error}")
            results[key] = {"key": key, "name": meta["name"], "error": str(error)}

    payload = {
        "ok": bool(results),
        "generated_at": datetime.now(CN_TZ).isoformat(timespec="seconds"),
        "params": {
            "index": tokens, "years": args.years, "zigzag_pct": args.zigzag,
            "out_dir": args.out_dir, "chart": not args.no_chart,
        },
        "indices": results,
        "charts": charts,
        "errors": errors,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2 if args.pretty else None))
    return 0


if __name__ == "__main__":
    sys.exit(main())
