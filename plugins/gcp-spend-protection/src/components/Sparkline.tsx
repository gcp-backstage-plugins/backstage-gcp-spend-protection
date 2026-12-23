import { Text } from '@backstage/ui';

/** 30-day daily spend as a small SVG line (issue #13). No chart library: one polyline, scaled to the highest day. */
export function Sparkline(props: {
  points: Array<{ date: string; netCost: number }>;
  label: string;
  width?: number;
  height?: number;
}) {
  const { points, label, width = 120, height = 28 } = props;
  if (points.length === 0) {
    return (
      <Text variant="body-small" color="secondary">
        No data
      </Text>
    );
  }
  const max = Math.max(...points.map(p => p.netCost));
  const step = points.length > 1 ? width / (points.length - 1) : 0;
  const y = (v: number) =>
    max > 0 ? height - (v / max) * (height - 2) - 1 : height - 1;
  const coords = points
    .map((p, i) => `${(i * step).toFixed(1)},${y(p.netCost).toFixed(1)}`)
    .join(' ');
  return (
    <svg
      role="img"
      aria-label={`${label}: daily spend over the last 30-day window, max ${max.toFixed(
        2,
      )}`}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      <polyline
        points={coords}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
      />
    </svg>
  );
}
