'use client';

// Apache ECharts wrapper (https://echarts.apache.org — Apache-2.0).
// Tree-shaken: only the chart types + components we actually use are
// registered, so the bundle stays small. Browser-only by design — the
// chart initializes in an effect (never during SSR), auto-resizes with its
// container, and is disposed on unmount so no canvas leaks between page
// navigations. The palette mirrors globals.css so charts sit natively in
// the UI.

import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart, PieChart } from 'echarts/charts';
import {
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  MarkLineComponent,
  TooltipComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([
  BarChart,
  LineChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  MarkLineComponent,
  CanvasRenderer,
]);

// Colors from app/globals.css — keep in sync. Series colors are one
// step more vivid than their text-token counterparts (like status dots):
// charts read at a glance, text reads at length.
export const CHART = {
  blue: '#0071e3',
  blueDark: '#0063c4',
  blueLight: '#a9cdf0',
  blueTint: '#e9f2fd',
  success: '#1d9e44',
  successBg: '#e8f6ec',
  warning: '#b7791f',
  warningBg: '#fdf3e3',
  error: '#d93025',
  errorBg: '#fdeceb',
  textMuted: '#86868b',
  surface: '#ffffff',
  hairline: '#e6e6eb',
};

// A small shared base so every chart on the site feels the same: modest
// grid, quiet axis lines, muted labels, cross-hair tooltip.
export function baseAxis() {
  return {
    axisLine: { lineStyle: { color: CHART.hairline } },
    axisTick: { show: false },
    axisLabel: { color: CHART.textMuted, fontSize: 11 },
    splitLine: { lineStyle: { color: CHART.hairline, type: 'solid' as const } },
  };
}

export type EChartOption = echarts.EChartsCoreOption;

export default function EChart({
  option,
  height = 240,
}: {
  option: EChartOption;
  height?: number;
}) {
  const divRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  // Create exactly once per mount; tear down cleanly on unmount.
  useEffect(() => {
    if (!divRef.current) return;
    const chart = echarts.init(divRef.current);
    chartRef.current = chart;
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(divRef.current);
    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  // notMerge: a changed option fully replaces the previous one — pages pass
  // options built from fresh data, and we never want stale series lingering.
  useEffect(() => {
    chartRef.current?.setOption(option, { notMerge: true });
  }, [option]);

  return <div ref={divRef} style={{ width: '100%', height }} />;
}
