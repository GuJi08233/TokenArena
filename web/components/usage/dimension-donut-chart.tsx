"use client";

import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";

export type DimensionDonutSlice = {
  key: string;
  name: string;
  value: number;
  share: number;
  color: string;
  isOthers: boolean;
};

type DimensionDonutChartProps = {
  slices: DimensionDonutSlice[];
  activeSliceKey: string | null;
  selectedKeys: readonly string[];
  centerLabel: string;
  centerValue: string;
  centerSubtext: string;
  onHoverSlice: (key: string | null) => void;
  onSelectSlice: (key: string) => void;
};

const DONUT_SIZE = 176;

export function DimensionDonutChart({
  slices,
  activeSliceKey,
  selectedKeys,
  centerLabel,
  centerValue,
  centerSubtext,
  onHoverSlice,
  onSelectSlice,
}: DimensionDonutChartProps) {
  const selectedSet = new Set(selectedKeys);
  const hasSelection = selectedSet.size > 0;
  const hasHover = activeSliceKey !== null;

  return (
    <div
      className="relative mx-auto shrink-0"
      style={{ width: `${DONUT_SIZE}px`, height: `${DONUT_SIZE}px` }}
    >
      <ResponsiveContainer
        width="100%"
        height="100%"
        initialDimension={{ width: DONUT_SIZE, height: DONUT_SIZE }}
      >
        <PieChart>
          <Pie
            data={slices}
            dataKey="value"
            nameKey="name"
            cx="50%"
            cy="50%"
            innerRadius={56}
            outerRadius={78}
            startAngle={90}
            endAngle={-270}
            paddingAngle={slices.length > 1 ? 2 : 0}
            cornerRadius={3}
            stroke="none"
            isAnimationActive={false}
            onMouseLeave={() => onHoverSlice(null)}
          >
            {slices.map((slice) => {
              const isHovered = activeSliceKey === slice.key;
              const isSelected = selectedSet.has(slice.key);
              const fillOpacity = hasHover
                ? isHovered
                  ? 1
                  : 0.28
                : hasSelection
                  ? isSelected
                    ? 1
                    : 0.32
                  : 1;

              return (
                <Cell
                  key={slice.key}
                  fill={slice.color}
                  fillOpacity={fillOpacity}
                  className={
                    slice.isOthers
                      ? "outline-none transition-opacity duration-150"
                      : "cursor-pointer outline-none transition-opacity duration-150"
                  }
                  onMouseEnter={() => onHoverSlice(slice.key)}
                  onClick={() => {
                    if (!slice.isOthers) {
                      onSelectSlice(slice.key);
                    }
                  }}
                />
              );
            })}
          </Pie>
        </PieChart>
      </ResponsiveContainer>

      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
        <span className="w-full truncate text-[11px] leading-tight text-muted-foreground">
          {centerLabel}
        </span>
        <span className="mt-0.5 w-full truncate text-base font-semibold tracking-tight text-foreground tabular-nums">
          {centerValue}
        </span>
        <span className="mt-0.5 w-full truncate text-[11px] leading-tight text-muted-foreground tabular-nums">
          {centerSubtext}
        </span>
      </div>
    </div>
  );
}
