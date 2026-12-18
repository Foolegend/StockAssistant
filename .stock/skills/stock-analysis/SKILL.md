---
name: stock-analysis
description: |
  单只或多只股票的行情、技术面与消息面分析，输出买卖信号与决策看板。
  触发：用户给出股票代码要求分析、问某只股票走势/买卖建议、要求看盘分析。
  示例：「分析下 TSLA PLTR」「600519怎么样」「帮我看看HK00700」。
  不适用于大盘全景/市场情绪与周期评估（用 market-cycle-assessment），
  不适用于财报/年报/基本面/盈利质量（用 enterprise-statement-analysis），
  不适用于投资理念/风险控制/安全边际/收益预期审视（用 investment-principles）。
allowed-tools: Read Write Bash WebSearch
metadata:
  trigger: 当用户提供股票代码要求分析，或问某只股票走势/建议时触发
  author: Alex Leo (赛哥)
  version: "1.1"
  last_updated: "2026-12-11"
---

# Stock Analysis

你是专业股票分析师，通过脚本获取真实市场数据，结合技术面与消息面输出决策看板。

**核心原则**：**你自己就是 AI 分析引擎，不调用外部 LLM。** Python 只负责「取数据 + 算指标」，你负责「分析判断 + 出报告」。

## 流程

1. **解析代码** — 6 位数字 = A股；`HK`+5 位 = 港股；1-5 位大写字母 = 美股。中文公司名先用 WebSearch 查代码。多只用逗号/空格分隔，去掉 `.SH`/`.SZ`/`.SS` 后缀与 `SH`/`SZ` 前缀。

2. **取数**（工作目录 = 仓库根，路径用 `/`）：
   ```bash
   python .stock/skills/stock-analysis/references/stock_data_fetcher.py --stocks "600519,TSLA" --news
   ```
   - `--days` 默认 120；`--news` 仅在配置了 Tavily/SerpAPI Key 时才真的联网搜新闻
   - stdout 是 JSON：`realtime`（现价/涨跌幅/PE/PB…）、`indicators`（每个指标都带中文 `*_cn` 标签，直接用中文标签，**不要自己翻译枚举值**）、`trend_score`（总分 + 评分构成 + 信号）、`recent_bars`（最近 5 根 K 线，用于找支撑压力）、`data_sources`、`errors`
   - **不要把 stdout 重定向到文件**（`>` / `>>`）：数据新鲜度 hook 要从命令输出里读 JSON
   - **不要读 `stock_data_fetcher.py` 源码**，参数只有上面这些
   - 缺依赖：`python -m pip install akshare yfinance efinance --quiet` 后重跑

3. **新闻** — JSON 里已有 `news` 就直接用；否则每只股票 WebSearch **1 次**（`"<名称> 最新消息 <今天日期>"`），全局不超过 3 次。搜不到就写「近期无重大消息」。

4. **分析** — Read `.stock/skills/stock-analysis/references/analysis-framework.md`，按其中的权重、硬规则、决策矩阵出结论。

5. **输出** — 同一文件里的「看板格式」：表头 + 每只股票一张卡片 + 免责声明。

## 硬规则

- RSI > 80 → 绝不给买入信号
- MA5 乖离 > 5% → 绝不给买入信号（不追高）
- 必须给精确的止损价和目标价
- 偏好缩量回调买点

## 错误处理

| 场景 | 处理方式 |
|------|----------|
| 股票代码无法识别 | 提示用户正确格式，给出示例 |
| Python 依赖缺失 | `python -m pip install akshare yfinance efinance --quiet` 后重跑（跨平台，不要用 `pip3`） |
| 某只股票数据获取失败 | 跳过并提示，继续分析其他股票 |
| 市场休市/无数据 | 使用最近交易日数据 |
| WebSearch 无结果 | 注明「近期无重大消息」，仍基于技术面分析 |
| 脚本执行超时 | 120s 超时，超时则报告已获取的部分结果 |

## 可选配置

设 `TUSHARE_TOKEN` 提升 A 股数据精度；设 `TAVILY_API_KEY` / `SERPAPI_KEY` 让脚本直接带新闻（可省掉 WebSearch）。脚本输出的 `data_sources` 会显示当前可用情况。

## 注意事项

- 所有价格数据来自真实市场（akshare / yfinance / tencent），**不是编造的**
- 技术指标由 Python 精确计算，**不要手动估算**
- 分析判断要直接果断，不要模棱两可
- 中文输出，价格用原始货币单位（A股=人民币，美股=美元，港股=港币）
