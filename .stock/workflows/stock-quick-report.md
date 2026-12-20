---
name: stock-quick-report
description: 并行生成单只股票的技术面与基本面快速简报
argument-hint: "<股票代码或名称>"
agent: investment-analyst
steps:
  - parallel:
      - id: technical
        description: 技术面分析
        prompt: |
          针对 {{args}} 做技术面与趋势分析，聚焦近期价格结构、关键支撑阻力和主要风险，给出清晰结论。
      - id: fundamental
        description: 基本面分析
        prompt: |
          针对 {{args}} 做基本面与估值分析，聚焦财务质量、成长性、估值和主要风险，给出清晰结论。
---
# {{args}} 快速简报

## 技术面
{{technical}}

## 基本面
{{fundamental}}
