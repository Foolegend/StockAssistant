export const meta = {
  description: '并行生成单只股票的技术面与基本面快速简报',
  argumentHint: '<股票代码或名称>',
};

export default async function workflow(ctx) {
  const target = ctx.args.trim();
  if (!target) {
    return '请提供股票代码或名称，例如：/stock-quick-report 600519';
  }
  ctx.log(`开始并行分析：${target}`);
  const [technical, fundamental] = await ctx.parallel(
    [
      () =>
        ctx.agent({
          prompt: `针对 ${target} 做技术面与趋势分析，聚焦近期价格结构、关键支撑阻力和主要风险，给出清晰结论。`,
          description: '技术面分析',
          subagent_type: 'investment-analyst',
        }),
      () =>
        ctx.agent({
          prompt: `针对 ${target} 做基本面与估值分析，聚焦财务质量、成长性、估值和主要风险，给出清晰结论。`,
          description: '基本面分析',
          subagent_type: 'investment-analyst',
        }),
    ],
    2,
  );
  return `# ${target} 快速简报\n\n## 技术面\n${technical}\n\n## 基本面\n${fundamental}`;
}
