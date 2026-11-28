#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""由指数月度 CSV 生成「面积走势图 PNG」+「含原生 AreaChart 的 Excel」。

用法：
    python build_index_chart.py --csv data/sh000001_monthly.csv \
        --name 上证指数 --out-dir out [--log]

标注点（默认自动）：
    不传 --markers 时，自动按「每 5 年 + 3 月」生成关键时点，
    即 1993年3月 / 1998年3月 / 2003年3月 / 2008年3月 / 2013年3月 /
    2018年3月 / 2023年3月 …（锚点年 1993，可调 --marker-anchor / --marker-interval）。
    想手工指定时传 --markers 1993-03,1998-03；想全关掉传 --no-markers。

产出：
    <out-dir>/<name>_走势图.png
    <out-dir>/<name>_月度数据.xlsx
    stdout：产物验收摘要 JSON（点数、首末、最高、每个标注点取值）
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.dates as mdates  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
import pandas as pd  # noqa: E402
from matplotlib import font_manager  # noqa: E402
from openpyxl import Workbook  # noqa: E402
from openpyxl.chart import AreaChart, Reference  # noqa: E402
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side  # noqa: E402
from openpyxl.utils import get_column_letter  # noqa: E402

CJK_CANDIDATES = [
    "Noto Sans CJK SC", "Source Han Sans SC", "WenQuanYi Zen Hei",
    "Microsoft YaHei", "SimHei", "Droid Sans Fallback",
]


def setup_cjk_font() -> str | None:
    """挑一个可用的中文字体，返回字体名；找不到返回 None。"""
    available = {f.name for f in font_manager.fontManager.ttflist}
    for name in CJK_CANDIDATES:
        if name in available:
            plt.rcParams["font.sans-serif"] = [name]
            plt.rcParams["font.family"] = "sans-serif"
            plt.rcParams["axes.unicode_minus"] = False
            return name
    plt.rcParams["axes.unicode_minus"] = False
    return None


def parse_markers(raw: str | None) -> list[str]:
    """'1993-03, 1998-03' -> ['1993-03', '1998-03']，同时兼容 1993-3 / 1993/3。"""
    if not raw:
        return []
    out = []
    for token in raw.replace("，", ",").replace("/", "-").split(","):
        token = token.strip()
        if not token:
            continue
        y, _, m = token.partition("-")
        out.append(f"{int(y):04d}-{int(m):02d}")
    return out


def auto_markers(monthly: pd.DataFrame, interval_years: int = 5,
                 anchor_year: int = 1993, month: int = 3) -> list[str]:
    """按固定间隔生成关键时点：1993/1998/2003/… 年 3 月。

    起点取「不早于数据首月的第一个锚点」，终点取「不晚于数据末月的最后一个锚点」；
    这样不管指数从哪一年上市，标注都是整齐的等间隔序列。
    """
    first_ym = str(monthly["date"].iloc[0])
    last_ym = str(monthly["date"].iloc[-1])
    start_year = int(first_ym[:4])
    end_year = int(last_ym[:4])

    # 第一个 >= start_year 的锚点年
    year = anchor_year + max(0, (start_year - anchor_year + interval_years - 1)
                             // interval_years) * interval_years
    out = []
    while year <= end_year:
        ym = f"{year:04d}-{month:02d}"
        if first_ym <= ym <= last_ym:
            out.append(ym)
        year += interval_years
    return out


def fmt_ym(ym: str) -> str:
    """'1993-03' -> '1993年3月'。"""
    y, _, m = ym.partition("-")
    return f"{int(y)}年{int(m)}月"


def marker_value(monthly: pd.DataFrame, ym: str) -> tuple[float | None, str]:
    """返回 (收盘值, 说明)。值不在数据范围内时返回 (None, 说明)。"""
    hit = monthly[monthly["date"] == ym]
    if hit.empty:
        first, last = monthly["date"].iloc[0], monthly["date"].iloc[-1]
        if ym < first:
            return None, f"早于数据起点 {first}"
        if ym > last:
            return None, f"晚于数据终点 {last}"
        return None, "该月无数据"
    return round(float(hit["close"].iloc[0]), 2), ""


# ---------------------------------------------------------------- PNG

def _text_width_pt(fig, text: str, fontsize: float) -> float:
    """估算文本宽度（pt），用于给标注标签排布留位。"""
    probe = fig.text(0, 0, text, fontsize=fontsize)
    fig.canvas.draw()
    bbox = probe.get_window_extent(renderer=fig.canvas.get_renderer())
    probe.remove()
    return bbox.width / fig.dpi * 72.0


def render_png(monthly: pd.DataFrame, name: str, out_path: Path,
               markers: list[str], log_scale: bool,
               title: str | None, marker_label: bool = True) -> dict:
    x = pd.to_datetime(monthly["date"] + "-01")
    y = monthly["close"].astype(float).to_numpy()

    fig, ax = plt.subplots(figsize=(15, 8), dpi=150)
    ax.fill_between(x, y, alpha=0.26, color="#c0392b", label="_nolegend_")
    ax.plot(x, y, color="#c0392b", linewidth=1.5, label=f"{name} 月度收盘点位")

    # 标注线画在曲线下方，日期标签贴在绘图区顶部，互不遮挡
    marker_info = []
    drawn = 0
    for ym in markers:
        value, note = marker_value(monthly, ym)
        if value is None:
            marker_info.append({"ym": ym, "label": fmt_ym(ym), "close": None,
                                "note": note})
            continue
        stamp = pd.Timestamp(ym + "-01")
        ax.axvline(stamp, color="#d62728", linestyle="--", linewidth=1.0, alpha=0.55,
                   zorder=2)
        ax.scatter([stamp], [value], s=46, color="#d62728", zorder=5,
                   edgecolors="white", linewidths=0.9)
        marker_info.append({"ym": ym, "label": fmt_ym(ym), "close": value,
                            "note": note})
        drawn += 1

    ax.set_xlabel("")
    ax.set_ylabel("收盘点位（点）")
    ax.grid(True, which="major", axis="both", color="#dcdcdc", linewidth=0.7)
    ax.set_axisbelow(True)

    locator = mdates.YearLocator(2)
    ax.xaxis.set_major_locator(locator)
    ax.xaxis.set_major_formatter(mdates.DateFormatter("%Y"))
    ax.set_xlim(x.iloc[0], x.iloc[-1])
    if log_scale:
        ax.set_yscale("log")
        ax.set_ylim(bottom=max(1e-6, y.min() * 0.72))
    else:
        ax.set_ylim(bottom=max(0, y.min() * 0.85), top=y.max() * 1.18)

    # --- 标注：日期标签排在绘图区上方的留白带里，按需多行错开，永不互相压住
    if marker_label:
        dated = [info for info in marker_info if info["close"] is not None]
        if dated:
            x0, x1 = ax.get_xlim()
            span = x1 - x0
            # 标签宽度 → 轴比例
            widths = {info["ym"]: _text_width_pt(fig, info["label"], 9)
                      for info in dated}
            rows: list[list[dict]] = []   # 每行存 {info, x_frac, w_frac}
            for info in sorted(dated, key=lambda d: d["ym"]):
                stamp = pd.Timestamp(info["ym"] + "-01")
                xf = (mdates.date2num(stamp) - x0) / span
                wf = widths[info["ym"]] / (fig.get_size_inches()[0] * 72.0)
                placed = False
                for row in rows:
                    last = row[-1]
                    if xf - last["w_frac"] / 2 - (last["x_frac"] + last["w_frac"] / 2) > 0.004:
                        row.append({"info": info, "x_frac": xf, "w_frac": wf})
                        placed = True
                        break
                if not placed:
                    rows.append([{"info": info, "x_frac": xf, "w_frac": wf}])
            # 每行 16pt，行高足够容纳标签 + 间距
            row_h = 16.0
            for r, row in enumerate(rows):
                for cell in row:
                    info = cell["info"]
                    stamp = pd.Timestamp(info["ym"] + "-01")
                    ax.annotate(
                        info["label"],
                        xy=(stamp, 1.0), xycoords=("data", "axes fraction"),
                        xytext=(0, 4 + r * row_h), textcoords="offset points",
                        ha="center", va="bottom",
                        fontsize=9, color="#8b0000", zorder=6,
                        bbox=dict(boxstyle="round,pad=0.18", fc="white",
                                  ec="#d62728", alpha=0.85, lw=0.6),
                        annotation_clip=False,
                    )
            # 标题上移，给标签带留出空间
            label_band = len(rows) * row_h + 8
        else:
            label_band = 0
    else:
        label_band = 0

    ax.set_title(title or f"{name} 月度收盘点位走势（{monthly['date'].iloc[0]} ~ "
                           f"{monthly['date'].iloc[-1]}，共 {len(monthly)} 个月）",
                 fontsize=15, pad=label_band + 12)

    # --- 标注：数值标签贴在曲线点旁边（高点在上、低点在下，避免压线）
    for info in marker_info:
        if info["close"] is None:
            continue
        stamp = pd.Timestamp(info["ym"] + "-01")
        above = info["close"] > y.mean()
        ax.annotate(
            f"{info['close']:,.0f}",
            xy=(stamp, info["close"]), xytext=(9, 7 if above else -7),
            textcoords="offset points",
            fontsize=9, color="#8b0000", zorder=7,
            ha="left", va="bottom" if above else "top",
            bbox=dict(boxstyle="round,pad=0.22", fc="white", ec="#d62728",
                      alpha=0.88, lw=0.7),
        )

    leg = ax.legend(loc="upper left", frameon=True, framealpha=0.9, fontsize=10)
    leg.set_zorder(8)

    for label in ax.get_xticklabels():
        label.set_rotation(0)
        label.set_ha("center")

    fig.tight_layout()
    fig.savefig(out_path, bbox_inches="tight")
    plt.close(fig)
    return {"markers": marker_info, "markers_drawn": drawn}


# ---------------------------------------------------------------- Excel

HEADER_FILL = PatternFill("solid", fgColor="1F4E79")
HEADER_FONT = Font(name="Arial", size=11, bold=True, color="FFFFFF")
TITLE_FONT = Font(name="Arial", size=14, bold=True, color="1F4E79")
ZEBRA_FILL = PatternFill("solid", fgColor="F2F7FB")
THIN = Side(style="thin", color="B7C9D6")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)


def build_excel(monthly: pd.DataFrame, name: str, out_path: Path,
                markers: list[str], marker_info: list[dict],
                source: str) -> None:
    wb = Workbook()
    marker_set = set(markers)

    # --- 工作表 1：月度数据
    ws = wb.active
    ws.title = "月度数据"
    n = len(monthly)
    last_row = 3 + n

    ws["A1"] = f"{name} 月度数据（{monthly['date'].iloc[0]} ~ {monthly['date'].iloc[-1]}）"
    ws["A1"].font = TITLE_FONT
    ws["A2"] = (f"数据来源：{source or '未知'}｜共 {n} 个月度数据点｜"
                "月涨跌幅为公式列（=（本月收盘-上月收盘）/上月收盘×100），打开表格自动重算"
                "；图表为 Excel 原生 AreaChart，引用本表数据，改数值后曲线联动更新。")
    ws["A2"].font = Font(name="Arial", size=9, italic=True, color="666666")

    headers = ["年月", "年份", "月份", "月开盘", "月最高", "月最低", "月末收盘",
               "月涨跌幅(%)", "数据来源", "关键时点"]
    for col, head in enumerate(headers, start=1):
        cell = ws.cell(row=3, column=col, value=head)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.border = BORDER

    for i, row in enumerate(monthly.itertuples(index=False), start=4):
        ym = str(row.date)
        year, _, month = ym.partition("-")
        values = [ym, int(year), int(month), float(row.open), float(row.high),
                  float(row.low), float(row.close)]
        for col, value in enumerate(values, start=1):
            cell = ws.cell(row=i, column=col, value=value)
            cell.border = BORDER
            cell.font = Font(name="Arial", size=10)
            if col >= 4:
                cell.number_format = "#,##0.00"
            if i % 2 == 0:
                cell.fill = ZEBRA_FILL
        # 月涨跌幅：首行留空，其余用公式，引用上月收盘
        pct = ws.cell(row=i, column=8)
        if i == 4:
            pct.value = None
        else:
            pct.value = f"=IFERROR((G{i}-G{i-1})/G{i-1}*100,\"\")"
        pct.number_format = "0.00"
        pct.border = BORDER
        pct.font = Font(name="Arial", size=10)
        if i % 2 == 0:
            pct.fill = ZEBRA_FILL
        src = ws.cell(row=i, column=9, value=row.source)
        src.border = BORDER
        src.font = Font(name="Arial", size=9, color="777777")
        if i % 2 == 0:
            src.fill = ZEBRA_FILL
        # 关键时点：标注月份打 ★，方便在 Excel 里直接筛选/做辅助系列
        mk = ws.cell(row=i, column=10, value="★" if ym in marker_set else "")
        mk.border = BORDER
        mk.font = Font(name="Arial", size=11, bold=True, color="C00000")
        mk.alignment = Alignment(horizontal="center")

    widths = [11, 8, 8, 12, 12, 12, 13, 13, 16, 10]
    for col, width in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(col)].width = width
    ws.freeze_panes = "A4"

    # --- 工作表 2：图表（原生 AreaChart）
    cs = wb.create_sheet("图表")
    cs["A1"] = f"{name} 月度收盘点位面积图（Excel 原生图表，数据源：月度数据!G4:G{last_row}）"
    cs["A1"].font = TITLE_FONT
    chart = AreaChart()
    chart.title = f"{name} 月度收盘点位走势"
    chart.style = 2
    chart.y_axis.title = "收盘点位（点）"
    chart.x_axis.title = "年月"
    chart.height = 11
    chart.width = 26
    data = Reference(ws, min_col=7, min_row=3, max_row=last_row)
    cats = Reference(ws, min_col=1, min_row=4, max_row=last_row)
    chart.add_data(data, titles_from_data=True)
    chart.set_categories(cats)
    chart.x_axis.tickLblSkip = 60   # 每 60 个月 = 5 年一个刻度，与图上标注同节奏
    chart.x_axis.tickMarkSkip = 60
    cs.add_chart(chart, "A3")

    # --- 工作表 3：关键时点
    ms = wb.create_sheet("关键时点")
    ms["A1"] = "关键时点标注"
    ms["A1"].font = TITLE_FONT
    ms["A2"] = "时间点、对应收盘值（与月度数据表一致）；超出数据范围的时间点会注明。"
    ms["A2"].font = Font(name="Arial", size=9, italic=True, color="666666")
    for col, head in enumerate(["时间点", "标注日期", "当月收盘", "说明"], start=1):
        cell = ms.cell(row=3, column=col, value=head)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = Alignment(horizontal="center")
        cell.border = BORDER
    for i, info in enumerate(marker_info, start=4):
        ms.cell(row=i, column=1, value=info["ym"]).border = BORDER
        ms.cell(row=i, column=2, value=info.get("label", fmt_ym(info["ym"]))).border = BORDER
        c = ms.cell(row=i, column=3, value=info["close"] if info["close"] is not None else "—")
        c.number_format = "#,##0.00"
        c.border = BORDER
        note = ms.cell(row=i, column=4, value=info["note"] or "落在数据范围内")
        note.border = BORDER
        if i % 2 == 0:
            for col in (1, 2, 3, 4):
                ms.cell(row=i, column=col).fill = ZEBRA_FILL
    for col, width in enumerate([14, 14, 14, 34], start=1):
        ms.column_dimensions[get_column_letter(col)].width = width

    wb.save(out_path)


def maybe_recalc(path: Path) -> str | None:
    """有 LibreOffice 时重算公式；没有则返回提示。"""
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return "未检测到 LibreOffice，公式列将在 Excel/WPS 打开时自动重算"
    tmp = path.parent / "_recalc"
    tmp.mkdir(exist_ok=True)
    try:
        subprocess.run(
            [soffice, "--headless", "--convert-to", "xlsx", "--outdir", str(tmp),
             str(path)],
            check=True, capture_output=True, timeout=180,
        )
        produced = tmp / path.name
        if produced.exists():
            shutil.move(str(produced), str(path))
    except Exception as exc:  # noqa: BLE001
        return f"LibreOffice 重算失败（不影响交付）: {exc}"
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return None


# ---------------------------------------------------------------- 主流程

def main(argv: list[str] | None = None) -> int:
    # Windows 控制台默认 GBK，中文 JSON 会被转成乱码；强制 UTF-8 输出
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass

    ap = argparse.ArgumentParser(description="生成指数走势面积图与 Excel")
    ap.add_argument("--csv", required=True, help="fetch_index_data.py 产出的月度 CSV")
    ap.add_argument("--name", required=True, help="指数显示名，如 上证指数")
    ap.add_argument("--out-dir", default="out", help="产物输出目录")
    ap.add_argument("--markers", default="",
                    help="手工指定标注时间点，逗号分隔，如 1993-03,1998-03；"
                         "不传则按 --marker-interval 自动生成等间隔关键时点")
    ap.add_argument("--no-markers", action="store_true", help="不画任何标注")
    ap.add_argument("--marker-interval", type=int, default=5,
                    help="自动标注的间隔年数（默认 5）")
    ap.add_argument("--marker-anchor", type=int, default=1993,
                    help="自动标注的锚点年（默认 1993，序列为 1993/1998/2003/…）")
    ap.add_argument("--marker-month", type=int, default=3,
                    help="自动标注的月份（默认 3，即 3 月）")
    ap.add_argument("--log", action="store_true", help="纵轴用对数刻度")
    ap.add_argument("--title", default=None, help="自定义图表标题")
    args = ap.parse_args(argv)

    csv_path = Path(args.csv)
    if not csv_path.exists():
        raise SystemExit(f"找不到数据文件: {csv_path}")
    monthly = pd.read_csv(csv_path, dtype={"date": str})
    monthly = monthly.dropna(subset=["date"]).sort_values("date").reset_index(drop=True)
    monthly["close"] = pd.to_numeric(monthly["close"], errors="coerce")
    monthly = monthly.dropna(subset=["close"]).reset_index(drop=True)
    if monthly.empty:
        raise SystemExit(f"数据文件没有可用数据: {csv_path}")

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    font = setup_cjk_font()

    markers = parse_markers(args.markers)
    marker_mode = "manual"
    if args.no_markers:
        markers = []
        marker_mode = "none"
    elif not markers:
        markers = auto_markers(monthly, args.marker_interval, args.marker_anchor,
                               args.marker_month)
        marker_mode = "auto"
    png_path = out_dir / f"{args.name}_走势图.png"
    xlsx_path = out_dir / f"{args.name}_月度数据.xlsx"

    info = render_png(monthly, args.name, png_path, markers, args.log, args.title)
    source = str(monthly["source"].iloc[0]) if "source" in monthly.columns else ""
    build_excel(monthly, args.name, xlsx_path, markers, info["markers"], source)
    recalc_note = maybe_recalc(xlsx_path)

    first = monthly.iloc[0]
    last = monthly.iloc[-1]
    max_row = monthly.loc[monthly["close"].idxmax()]
    min_row = monthly.loc[monthly["close"].idxmin()]
    summary = {
        "name": args.name,
        "source": source,
        "points": int(len(monthly)),
        "start": str(first["date"]),
        "end": str(last["date"]),
        "first_close": round(float(first["close"]), 2),
        "last_close": round(float(last["close"]), 2),
        "max_close": {"date": str(max_row["date"]),
                      "value": round(float(max_row["close"]), 2)},
        "min_close": {"date": str(min_row["date"]),
                      "value": round(float(min_row["close"]), 2)},
        "markers": info["markers"],
        "marker_mode": marker_mode,
        "markers_drawn": info["markers_drawn"],
        "png": str(png_path),
        "xlsx": str(xlsx_path),
        "cjk_font": font or "未找到中文字体（图中中文可能显示为方块）",
        "note": recalc_note,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
