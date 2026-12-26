"use client";

import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type Ref,
} from "react";
import {
  AnimatePresence,
  animate,
  motion,
  useInView,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useSpring,
  useTransform,
  type MotionValue,
} from "motion/react";
import { motionTokensV2 as motionTokens } from "../motion-tokens";
import styles from "./line-chart.module.css";

export interface LineChartSeries {
  /** Stable identity. A series keeps its line across data changes, so switching ranges morphs the path instead of redrawing it. */
  key: string;
  /** Name in the legend, the tooltip, and the data table. */
  label: string;
  /** Any CSS color. Defaults to the accent for the first series, then quieter neutral steps. */
  color?: string;
  /** Draws a dashed stroke, useful for a previous period or a target. */
  dashed?: boolean;
  /** Fills the area under the line with a faint tint of its color. Defaults to true for the first series. */
  area?: boolean;
}

export interface LineChartDatum {
  /** Stable identity, such as an ISO date. */
  key: string;
  /** Full label for the tooltip and screen readers, such as "Tue, Sep 15". */
  label: string;
  /** Short label on the x axis, such as "Sep 15". Leave it out to keep the axis quiet at that point. */
  axisLabel?: string;
  /** One value per series key. `null` leaves a gap (missed session); `undefined` counts as zero. */
  values: Record<string, number | null | undefined>;
  /** Optional per-series static dot color override (e.g., Crown / Spoon markers). */
  dotColors?: Record<string, string>;
}

/** Use a line chart for one or more measures over time, when the shape of the trend matters more than any single value. */
export interface LineChartProps {
  data: LineChartDatum[];
  series: LineChartSeries[];
  /** What is measured, such as "Signups". Names the chart for assistive technology. */
  label: string;
  /** Unit after each value in the tooltip, such as "ms". */
  unit?: string;
  /** Plot height in pixels. The width follows the container. */
  height?: number;
  /** Formats values in the tooltip and data table. */
  formatValue?: (value: number, series: LineChartSeries) => string;
  /** Formats the value axis. Defaults to a compact number, such as 1.2K. */
  formatTick?: (value: number) => string;
  /** Controlled hidden series keys. */
  hiddenSeries?: string[];
  defaultHiddenSeries?: string[];
  onHiddenSeriesChange?: (hidden: string[]) => void;
  /** Called as the crosshair moves, and with null when it leaves. Use it to drive a headline readout. */
  onActiveChange?: (index: number | null, datum: LineChartDatum | null) => void;
  /** Keeps the current lines on screen, dimmed, while the next range loads. */
  loading?: boolean;
  /** Shown when there are no points. */
  emptyLabel?: string;
  /** Series toggles above the plot. Shown by default when there is more than one series. */
  legend?: boolean;
  /** Header of the first column in the data table read by screen readers. */
  categoryLabel?: string;
  /** Smooth monotone curves that never swing past the data, or straight segments. */
  curve?: "smooth" | "linear";
  /** Minimum horizontal pixels per data point; enables horizontal scrolling with a fixed Y-axis gutter. */
  minPointWidth?: number;
  /** Auto-scrolls horizontally to the latest date when scrollable. Defaults to true. */
  scrollToEnd?: boolean;
  /** Always show node dots (and optional value labels) on data points. Great for single-series timelines. */
  showDots?: boolean;
  /** Show compact numeric labels above static dots (only when `showDots` is true). */
  showValues?: boolean;
  /** Optional explicit max Y bound (e.g., 100 for percentages). */
  yMax?: number;
  ref?: Ref<HTMLElement>;
  className?: string;
}

type Point = [x: number, value: number];
type SegmentSpec = { startIdx: number; endIdx: number; points: Point[] };
type TargetSeries = {
  /** Filled numeric shape over the full [0..1] domain (interpolated over null gaps) for smooth morphing. */
  dense: Point[];
  /** Boolean validity at each datum index (`false` = gap / did not play). */
  validity: boolean[];
  /** Contiguous runs of non-null datum indices. */
  segments: { startIdx: number; endIdx: number; xs: number[] }[];
  /** Isolated single non-null datum indices (cannot draw a line segment). */
  singles: number[];
};
type Track = {
  shape: Point[];
  validity: boolean[];
  segments: SegmentSpec[];
  singles: Point[];
  presence: number;
  fade: { stop: () => void } | null;
};

const { spring, duration, ease } = motionTokens;
const physical = (
  { visualDuration, bounce }: { visualDuration: number; bounce: number },
  restDelta = 0.001
) => {
  const root = (2 * Math.PI) / (visualDuration * 1.2);
  return {
    type: "spring" as const,
    stiffness: root * root,
    damping: 2 * (1 - bounce) * root,
    restDelta,
    restSpeed: restDelta * 2,
  };
};
const settle = physical(spring.smooth);
const glide = physical(spring.snappy, 0.0001);
const follow = { stiffness: glide.stiffness, damping: glide.damping, restDelta: 0.01 };
const draw = { duration: duration.considered, ease: [...ease.inOut] } as const;
const fadeFast = { duration: duration.instant, ease: [...ease.standard] } as const;

/** Room above top gridline, horizontal inset for scrollable edge labels, and tooltip gap. */
const TOP = 20,
  GAP = 12,
  SCROLL_PAD_X = 24;
const PALETTE = [
  "var(--accent)",
  "color-mix(in oklab, var(--foreground) 46%, var(--surface))",
  "color-mix(in oklab, var(--foreground) 26%, var(--surface))",
];
const grouped = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const colorOf = (series: LineChartSeries, index: number) =>
  series.color ?? PALETTE[Math.min(index, PALETTE.length - 1)];
const clean = (value: number) => Number(value.toPrecision(12));

/** Clean gridlines: smallest step of 1, 2, 2.5, 5, 10 covering data in <= 4 rows. */
function niceScale(low: number, high: number) {
  const lo = Math.min(0, low),
    hi = Math.max(high, lo + 1);
  const span = hi - lo,
    magnitude = 10 ** Math.floor(Math.log10(span / 4));
  for (const factor of [1, 2, 2.5, 5, 10]) {
    const step = factor * magnitude,
      bottom = Math.floor(lo / step) * step,
      top = Math.ceil(hi / step) * step;
    if ((top - bottom) / step <= 4 + 1e-9) {
      const ticks: number[] = [];
      for (let value = bottom; value <= top + step / 2; value += step) ticks.push(clean(value));
      return { min: clean(bottom), max: clean(top), ticks };
    }
  }
  return { min: lo, max: hi, ticks: [lo, hi] };
}

/** Monotone cubic spline sampled densely on x in [0, 1]. */
function curveFor(values: number[], smooth: boolean): Point[] {
  if (values.length === 0) return [];
  if (values.length === 1)
    return [
      [0, values[0]!],
      [1, values[0]!],
    ];
  const last = values.length - 1,
    step = 1 / last;
  if (!smooth) return values.map((value, index) => [index * step, value]);
  const slopes = values.slice(1).map((value, index) => (value - values[index]!) / step);
  const tangents = values.map((_, index) =>
    index === 0 || index === last
      ? 0
      : (Math.sign(slopes[index - 1]!) + Math.sign(slopes[index]!)) *
          Math.min(
            Math.abs(slopes[index - 1]!),
            Math.abs(slopes[index]!),
            Math.abs(slopes[index - 1]! + slopes[index]!) / 4
          ) || 0
  );
  if (last > 1) {
    tangents[0] = (3 * slopes[0]! - tangents[1]!) / 2;
    tangents[last] = (3 * slopes[last - 1]! - tangents[last - 1]!) / 2;
  } else {
    tangents[0] = slopes[0]!;
    tangents[1] = slopes[0]!;
  }
  const samples = Math.max(1, Math.min(16, Math.round(192 / last)));
  const points: Point[] = [];
  for (let index = 0; index < last; index++) {
    const low = Math.min(values[index]!, values[index + 1]!),
      high = Math.max(values[index]!, values[index + 1]!);
    for (let sample = 0; sample < samples; sample++) {
      const t = sample / samples,
        t2 = t * t,
        t3 = t2 * t;
      const value =
        (2 * t3 - 3 * t2 + 1) * values[index]! +
        (t3 - 2 * t2 + t) * step * tangents[index]! +
        (3 * t2 - 2 * t3) * values[index + 1]! +
        (t3 - t2) * step * tangents[index + 1]!;
      points.push([(index + t) * step, clamp(value, low, high)]);
    }
  }
  points.push([1, values[last]!]);
  return points;
}

/** Builds a dense continuous shape (for morphs) + contiguous valid segments (for null gaps). */
function buildTargetSeries(rawValues: (number | null)[], smooth: boolean): TargetSeries {
  const n = rawValues.length;
  const validity = rawValues.map((v) => v !== null && Number.isFinite(v));
  const last = Math.max(1, n - 1);

  // Fill null slots linearly between nearest valid neighbors solely so morphs stay smooth
  const filled = rawValues.map((v) => v ?? 0);
  const validIndices = validity.flatMap((ok, i) => (ok ? [i] : []));
  if (validIndices.length > 0 && validIndices.length < n) {
    for (let i = 0; i < n; i++) {
      if (validity[i]) continue;
      let prev = -1;
      let next = -1;
      for (const vi of validIndices) {
        if (vi < i) prev = vi;
        else if (vi > i && next === -1) next = vi;
      }
      if (prev === -1) filled[i] = rawValues[next]!;
      else if (next === -1) filled[i] = rawValues[prev]!;
      else {
        const ratio = (i - prev) / (next - prev);
        filled[i] = rawValues[prev]! + (rawValues[next]! - rawValues[prev]!) * ratio;
      }
    }
  }

  const dense = n === 0 ? [] : n === 1 ? [[0.5, filled[0]!]] as Point[] : curveFor(filled, smooth);

  // Build contiguous runs
  const segments: { startIdx: number; endIdx: number; xs: number[] }[] = [];
  const singles: number[] = [];
  let i = 0;
  while (i < n) {
    if (!validity[i]) {
      i++;
      continue;
    }
    const startIdx = i;
    while (i < n && validity[i]) i++;
    const endIdx = i - 1;
    if (startIdx === endIdx) {
      singles.push(startIdx);
    } else {
      const segVals = rawValues.slice(startIdx, endIdx + 1).map((v) => v ?? 0);
      const segCurve = curveFor(segVals, smooth);
      const segSpan = endIdx - startIdx;
      const xs = segCurve.map(([lx]) => (startIdx + lx * segSpan) / last);
      segments.push({ startIdx, endIdx, xs });
    }
  }

  return { dense, validity, segments, singles };
}

function valueAt(shape: Point[], x: number) {
  if (!shape.length) return 0;
  let low = 0,
    high = shape.length - 1;
  if (x <= shape[low]![0]) return shape[low]![1];
  if (x >= shape[high]![0]) return shape[high]![1];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (shape[middle]![0] < x) low = middle;
    else high = middle;
  }
  const [x0, y0] = shape[low]!,
    [x1, y1] = shape[high]!;
  return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

const update = (track: Track, patch: Partial<Track>) => Object.assign(track, patch);
const grid = Array.from({ length: 241 }, (_, index) => index / 240);
const subscribeNothing = () => () => {};

function useReducedMotionSafe() {
  const hydrated = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false
  );
  return !!useReducedMotion() && hydrated;
}

type Scale = { min: MotionValue<number>; max: MotionValue<number> };
function useRowY(value: number, scale: Scale, height: number) {
  return useTransform(() => {
    const span = scale.max.get() - scale.min.get() || 1;
    return Math.round(TOP + (1 - (value - scale.min.get()) / span) * (height - TOP)) + 0.5;
  });
}

function Gridline({ value, scale, height }: { value: number; scale: Scale; height: number }) {
  const y = useRowY(value, scale, height);
  return (
    <motion.line
      className={styles.grid}
      x1={0}
      x2="100%"
      y1={y}
      y2={y}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: fadeFast }}
      transition={{ duration: duration.standard, ease: [...ease.standard] }}
    />
  );
}

function TickLabel({
  value,
  scale,
  height,
  format,
}: {
  value: number;
  scale: Scale;
  height: number;
  format: (value: number) => string;
}) {
  const y = useRowY(value, scale, height);
  return (
    <motion.span
      className={styles.tick}
      style={{ y }}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: fadeFast }}
      transition={{ duration: duration.standard, ease: [...ease.standard] }}
    >
      <span className={styles.tickText}>{format(value)}</span>
    </motion.span>
  );
}

/** Axis labels that fit: when scrollable (`showAllLabels`), shows every labeled datum cleanly. */
function axisPicks(data: LineChartDatum[], width: number, showAllLabels: boolean) {
  const labeled = data.flatMap((item, index) => (item.axisLabel ? [index] : []));
  if (!labeled.length) return [];
  if (showAllLabels) return labeled;
  if (!width) return [];
  const room = Math.max(2, Math.floor(width / 76));
  const stride = Math.ceil(labeled.length / room);
  return labeled.reverse().filter((_, rank) => rank % stride === 0).reverse();
}

function buildSegmentsFromShape(target: TargetSeries, shape: Point[], dataLen: number): {
  segments: SegmentSpec[];
  singles: Point[];
} {
  const last = Math.max(1, dataLen - 1);
  const segments: SegmentSpec[] = target.segments.map((seg) => ({
    startIdx: seg.startIdx,
    endIdx: seg.endIdx,
    points: seg.xs.map((x) => [x, valueAt(shape, x)] as Point),
  }));
  const singles: Point[] = target.singles.map((idx) => {
    const x = dataLen === 1 ? 0.5 : idx / last;
    return [x, valueAt(shape, x)] as Point;
  });
  return { segments, singles };
}

export function LineChart({
  data,
  series,
  label,
  unit = "",
  height = 220,
  formatValue,
  formatTick = (value) => compact.format(value),
  hiddenSeries,
  defaultHiddenSeries,
  onHiddenSeriesChange,
  onActiveChange,
  loading = false,
  emptyLabel = "No data for this range",
  legend,
  categoryLabel = "Date",
  curve = "smooth",
  minPointWidth,
  scrollToEnd = true,
  showDots = false,
  showValues = false,
  yMax,
  ref,
  className,
}: LineChartProps) {
  const reduced = useReducedMotionSafe();
  const figure = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const clip = useRef<SVGRectElement>(null);
  const crosshair = useRef<SVGLineElement>(null);
  const lines = useRef(new Map<string, SVGPathElement>());
  const areas = useRef(new Map<string, SVGPathElement>());
  const dots = useRef(new Map<string, SVGCircleElement>());
  const singleDots = useRef(new Map<string, SVGElement>());
  const staticDots = useRef(new Map<string, SVGGElement>());
  const groups = useRef(new Map<string, SVGGElement>());
  useImperativeHandle(ref, () => figure.current as HTMLElement);
  const inView = useInView(figure, { once: true, amount: 0.2 });
  const uid = `line${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const last = data.length - 1;
  const empty = data.length === 0;
  const scrollable = !!minPointWidth && data.length > 1;
  const padX = scrollable ? SCROLL_PAD_X : 0;

  // Controlled/uncontrolled hidden series
  const [ownHidden, setOwnHidden] = useState<string[]>(defaultHiddenSeries ?? []);
  const hidden = hiddenSeries ?? ownHidden;
  const toggle = (key: string) => {
    const next = hidden.includes(key) ? hidden.filter((item) => item !== key) : [...hidden, key];
    if (hiddenSeries === undefined) setOwnHidden(next);
    onHiddenSeriesChange?.(next);
  };
  const visible = series.filter((item) => !hidden.includes(item.key));
  const showLegend = legend ?? series.length > 1;

  // Build dense morph curves + null-gap segment descriptors
  const signature = `${curve}|${yMax ?? ""}|${series.map((item) => item.key).join(",")}|${data
    .map(
      (item) =>
        `${item.key}:${series
          .map((line) => {
            const v = item.values[line.key];
            return v === null ? "NULL" : v ?? 0;
          })
          .join(",")}`
    )
    .join(";")}`;

  const targets = useMemo(() => {
    const map = new Map<string, TargetSeries>();
    for (const line of series) {
      const raw = data.map((item) => {
        const v = item.values[line.key];
        if (v === null) return null;
        return typeof v === "number" && Number.isFinite(v) ? v : 0;
      });
      map.set(line.key, buildTargetSeries(raw, curve === "smooth"));
    }
    return map;
  }, [signature]); // eslint-disable-line react-hooks/exhaustive-deps

  let low = Infinity,
    high = -Infinity;
  for (const line of visible) {
    for (const item of data) {
      const v = item.values[line.key];
      if (v === null) continue;
      const num = typeof v === "number" && Number.isFinite(v) ? v : 0;
      low = Math.min(low, num);
      high = Math.max(high, num);
    }
  }
  const effectiveHigh = yMax !== undefined ? Math.max(yMax, Number.isFinite(high) ? high : yMax) : high;
  const range = Number.isFinite(low) ? niceScale(low, effectiveHigh) : null;
  const [steady, setSteady] = useState(() => range ?? niceScale(0, yMax ?? 100));
  if (range && (range.min !== steady.min || range.max !== steady.max)) setSteady(range);
  const scale = { min: useMotionValue(steady.min), max: useMotionValue(steady.max) };

  // Scrubbing state
  const [active, setActive] = useState<number | null>(null);
  const [seenSignature, setSeenSignature] = useState(signature);
  if (seenSignature !== signature) {
    setSeenSignature(signature);
    setActive(null);
  }
  const index = active === null || empty ? null : Math.min(active, last);
  const scrubbing = index !== null;

  const width = useRef(0);
  const viewWidth = useRef(0);
  const [plotWidth, setPlotWidth] = useState(0);
  const tipSize = useRef({ w: 0, h: 0 });
  const tracks = useRef(new Map<string, Track>());
  const drawn = useMotionValue(0);
  const cursor = useMotionValue(1);
  const tipTargetX = useMotionValue(0),
    tipTargetY = useMotionValue(0);
  const tipSpringX = useSpring(tipTargetX, follow),
    tipSpringY = useSpring(tipTargetY, follow);
  const live = useRef({ series, hidden, data, targets, padX, showDots, showValues, formatValue });
  useLayoutEffect(() => {
    live.current = { series, hidden, data, targets, padX, showDots, showValues, formatValue };
  });

  // Coordinate helper mapping normalized x in [0, 1] into pixel X respecting horizontal scroll padding.
  const paint = useCallback(() => {
    const w = width.current;
    if (!w) return;
    const pX = live.current.padX;
    const innerW = Math.max(1, w - pX * 2);
    const toX = (normX: number) => pX + normX * innerW;
    const lo = scale.min.get(),
      span = scale.max.get() - lo || 1;
    const toY = (value: number) => TOP + (1 - (value - lo) / span) * (height - TOP);
    const at = cursor.get();
    const activeIdx =
      live.current.data.length > 1
        ? clamp(Math.round(at * (live.current.data.length - 1)), 0, live.current.data.length - 1)
        : 0;
    const dotYs: number[] = [];

    for (const line of live.current.series) {
      const track = tracks.current.get(line.key);
      if (!track) continue;
      const p = track.presence;
      const y = (value: number) => toY(lo + (value - lo) * p);

      let linePath = "";
      let areaPath = "";
      for (const seg of track.segments) {
        if (seg.points.length < 2) continue;
        const dSeg = `M${seg.points
          .map(([x, value]) => `${toX(x).toFixed(1)},${y(value).toFixed(1)}`)
          .join("L")}`;
        linePath += linePath ? ` ${dSeg}` : dSeg;
        const firstX = toX(seg.points[0]![0]).toFixed(1);
        const lastX = toX(seg.points[seg.points.length - 1]![0]).toFixed(1);
        const aSeg = `${dSeg}L${lastX},${height}L${firstX},${height}Z`;
        areaPath += areaPath ? ` ${aSeg}` : aSeg;
      }

      lines.current.get(line.key)?.setAttribute("d", linePath);
      areas.current.get(line.key)?.setAttribute("d", areaPath);

      const group = groups.current.get(line.key);
      if (group) group.style.opacity = String(p);

      // Update isolated single-day markers (when a player only attended an isolated date in Average mode)
      const singleGroup = singleDots.current.get(line.key);
      if (singleGroup) {
        const circles = singleGroup.querySelectorAll("circle");
        track.singles.forEach(([sx, sVal], sIdx) => {
          const c = circles[sIdx];
          if (c) {
            c.setAttribute("cx", toX(sx).toFixed(1));
            c.setAttribute("cy", y(sVal).toFixed(1));
          }
        });
      }

      // Update static persistent dots & labels (used on Profile Trajectory chart)
      if (live.current.showDots) {
        const sdGroup = staticDots.current.get(line.key);
        if (sdGroup) {
          const nodes = sdGroup.querySelectorAll("[data-node]");
          const dLen = live.current.data.length;
          nodes.forEach((node) => {
            const i = Number(node.getAttribute("data-node"));
            if (!Number.isFinite(i) || !track.validity[i]) {
              (node as SVGElement).style.display = "none";
              return;
            }
            (node as SVGElement).style.display = "";
            const normX = dLen <= 1 ? 0.5 : i / (dLen - 1);
            const cxVal = toX(normX);
            const cyVal = y(valueAt(track.shape, normX));
            const cEl = node.querySelector("circle");
            if (cEl) {
              cEl.setAttribute("cx", cxVal.toFixed(1));
              cEl.setAttribute("cy", cyVal.toFixed(1));
            }
            const tEl = node.querySelector("text");
            if (tEl) {
              tEl.setAttribute("x", cxVal.toFixed(1));
              tEl.setAttribute("y", (cyVal - 9).toFixed(1));
            }
          });
        }
      }

      const dot = dots.current.get(line.key);
      if (dot) {
        const isValid = track.validity[activeIdx] ?? false;
        if (track.shape.length && isValid) {
          const cy = y(valueAt(track.shape, at));
          dot.setAttribute("cx", toX(at).toFixed(1));
          dot.setAttribute("cy", cy.toFixed(1));
          dot.removeAttribute("data-gap");
          if (p > 0.5) dotYs.push(cy);
        } else {
          dot.setAttribute("data-gap", "true");
        }
      }
    }

    clip.current?.setAttribute("width", String(drawn.get() * (w + 16)));
    const cx = Math.round(toX(at)) + 0.5;
    crosshair.current?.setAttribute("x1", String(cx));
    crosshair.current?.setAttribute("x2", String(cx));

    // Clamp tooltip inside the currently visible scroll viewport so edge taps stay readable!
    const { w: tw, h: th } = tipSize.current;
    const scrollLeft = scroller.current?.scrollLeft ?? 0;
    const visW = viewWidth.current || w;
    const minTipX = scrollLeft + 4;
    const maxTipX = Math.max(minTipX, scrollLeft + visW - tw - 4);
    let x = cx + GAP;
    if (x + tw > scrollLeft + visW - 4) x = cx - GAP - tw;
    tipTargetX.set(clamp(x, minTipX, maxTipX));
    const middle = dotYs.length ? dotYs.reduce((sum, v) => sum + v, 0) / dotYs.length : height / 2;
    tipTargetY.set(clamp(middle - th / 2, 4, Math.max(4, height - th - 4)));
  }, [cursor, drawn, height, scale.max, scale.min, tipTargetX, tipTargetY]);

  useMotionValueEvent(cursor, "change", paint);
  useMotionValueEvent(drawn, "change", paint);
  useMotionValueEvent(scale.min, "change", paint);
  useMotionValueEvent(scale.max, "change", paint);
  useLayoutEffect(paint);

  // Measure plot & viewport widths
  useLayoutEffect(() => {
    const node = plot.current,
      scrollNode = scroller.current,
      bubble = tip.current;
    if (!node) return;
    const read = () => {
      width.current = node.clientWidth;
      viewWidth.current = scrollNode?.clientWidth || node.clientWidth;
      setPlotWidth(node.clientWidth);
      if (bubble) tipSize.current = { w: bubble.offsetWidth, h: bubble.offsetHeight };
      paint();
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(read);
    observer.observe(node);
    if (scrollNode) observer.observe(scrollNode);
    if (bubble) observer.observe(bubble);
    return () => observer.disconnect();
  }, [paint]);

  // Auto-scroll to latest date once data mounts (or count increases) when scrollable
  const hasAutoScrolled = useRef(false);
  const lastCountRef = useRef(0);
  useEffect(() => {
    if (!scrollable || !scrollToEnd || !scroller.current) return;
    if (!hasAutoScrolled.current || lastCountRef.current !== data.length) {
      hasAutoScrolled.current = true;
      lastCountRef.current = data.length;
      requestAnimationFrame(() => {
        if (scroller.current) {
          scroller.current.scrollLeft = scroller.current.scrollWidth;
        }
      });
    }
  }, [scrollable, scrollToEnd, data.length, plotWidth]);

  // Morph lines smoothly when data / mode changes
  const morph = useRef<{ stop: () => void } | null>(null);
  useEffect(() => {
    const moves: {
      track: Track;
      target: TargetSeries;
      xs: number[];
      from: number[];
      to: number[];
    }[] = [];

    for (const [key, target] of targets) {
      const built = buildSegmentsFromShape(target, target.dense, data.length);
      const track = tracks.current.get(key);
      if (!track) {
        tracks.current.set(key, {
          shape: target.dense,
          validity: target.validity,
          segments: built.segments,
          singles: built.singles,
          presence: live.current.hidden.includes(key) ? 0 : 1,
          fade: null,
        });
        continue;
      }
      if (!track.shape.length || !target.dense.length || reduced) {
        update(track, {
          shape: target.dense,
          validity: target.validity,
          segments: built.segments,
          singles: built.singles,
        });
        continue;
      }
      const xs = [...new Set([...grid, ...target.dense.map(([x]) => x)])].sort((a, b) => a - b);
      moves.push({
        track,
        target,
        xs,
        from: xs.map((x) => valueAt(track.shape, x)),
        to: xs.map((x) => valueAt(target.dense, x)),
      });
    }

    morph.current?.stop();
    if (!moves.length) {
      paint();
      return;
    }

    morph.current = animate(0, 1, {
      ...settle,
      restDelta: 0.0005,
      onUpdate: (progress) => {
        for (const move of moves) {
          const shape = move.xs.map(
            (x, at): Point => [x, move.from[at]! + (move.to[at]! - move.from[at]!) * progress]
          );
          const built = buildSegmentsFromShape(move.target, shape, data.length);
          update(move.track, {
            shape,
            validity: move.target.validity,
            segments: built.segments,
            singles: built.singles,
          });
        }
        paint();
      },
      onComplete: () => {
        for (const move of moves) {
          const built = buildSegmentsFromShape(move.target, move.target.dense, data.length);
          update(move.track, {
            shape: move.target.dense,
            validity: move.target.validity,
            segments: built.segments,
            singles: built.singles,
          });
        }
        paint();
      },
    });
    return () => morph.current?.stop();
  }, [data.length, paint, reduced, targets]);

  // Toggle series fade/flatten
  const hiddenKey = hidden.join("|");
  useEffect(() => {
    for (const [key, track] of tracks.current) {
      const to = hidden.includes(key) ? 0 : 1;
      if (track.presence === to) continue;
      track.fade?.stop();
      if (reduced) {
        update(track, { presence: to });
        continue;
      }
      update(track, {
        fade: animate(track.presence, to, {
          ...settle,
          onUpdate: (value) => {
            update(track, { presence: value });
            paint();
          },
        }),
      });
    }
    paint();
  }, [hiddenKey, paint, reduced]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (reduced) {
      scale.min.jump(steady.min);
      scale.max.jump(steady.max);
      return;
    }
    const controls = [animate(scale.min, steady.min, settle), animate(scale.max, steady.max, settle)];
    return () => controls.forEach((c) => c.stop());
  }, [reduced, scale.max, scale.min, steady]);

  // Draw left-to-right on first view
  useEffect(() => {
    if (empty) return;
    if (reduced) {
      drawn.jump(1);
      return;
    }
    if (!inView || drawn.get() >= 1) return;
    const controls = animate(drawn, 1, draw);
    return () => controls.stop();
  }, [drawn, empty, inView, reduced]);

  // Crosshair gliding
  const wasScrubbing = useRef(false);
  useEffect(() => {
    if (index === null) {
      wasScrubbing.current = false;
      return;
    }
    const to = last > 0 ? index / last : 0.5;
    if (reduced || !wasScrubbing.current) {
      cursor.jump(to);
      tipSpringX.jump(tipTargetX.get());
      tipSpringY.jump(tipTargetY.get());
    }
    wasScrubbing.current = true;
    if (reduced) return;
    const controls = animate(cursor, to, glide);
    return () => controls.stop();
  }, [cursor, index, last, reduced, tipSpringX, tipSpringY, tipTargetX, tipTargetY]);

  const onActive = useRef(onActiveChange);
  useLayoutEffect(() => {
    onActive.current = onActiveChange;
  });
  useEffect(() => {
    onActive.current?.(index, index === null ? null : data[index] ?? null);
  }, [index]); // eslint-disable-line react-hooks/exhaustive-deps

  const pointAt = (clientX: number) => {
    const rect = plot.current?.getBoundingClientRect();
    if (!rect?.width || last < 1) return Math.max(0, last);
    const innerW = Math.max(1, rect.width - padX * 2);
    return clamp(Math.round(((clientX - rect.left - padX) / innerW) * last), 0, last);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && scrubbing) {
      event.preventDefault();
      setActive(null);
      return;
    }
    const from = index ?? last + 1,
      page = Math.max(1, Math.round(data.length / 6));
    const next = (
      {
        ArrowLeft: from - 1,
        ArrowDown: from - 1,
        ArrowRight: index === null ? last : from + 1,
        ArrowUp: index === null ? last : from + 1,
        PageDown: from - page,
        PageUp: from + page,
        Home: 0,
        End: last,
      } as Record<string, number>
    )[event.key];
    if (next === undefined || empty) return;
    event.preventDefault();
    setActive(clamp(next, 0, last));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (empty) return;
    if (event.pointerType !== "mouse" && !scrollable) {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    setActive(pointAt(event.clientX));
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!empty && (event.pointerType === "mouse" || (!scrollable && event.buttons))) {
      setActive(pointAt(event.clientX));
    }
  };

  const format = (value: number, line: LineChartSeries) =>
    `${formatValue ? formatValue(value, line) : grouped.format(value)}${unit ? `${unit.startsWith("%") ? "" : " "}${unit}` : ""}`;

  const reading = index === null ? null : data[index];
  const valueText = reading
    ? `${reading.label}: ${visible
        .map((line) => {
          const v = reading.values[line.key];
          return v === null ? `${line.label} —` : `${line.label} ${format(v ?? 0, line)}`;
        })
        .join(", ")}`
    : empty
    ? emptyLabel
    : `${visible.length} of ${series.length} series shown`;

  const summary = empty
    ? `${label}. ${emptyLabel}.`
    : `${label}, ${data[0]!.label} to ${data[last]!.label}. ${visible
        .map((line) => {
          const v = data[last]!.values[line.key];
          return `${line.label}, latest ${v === null ? "did not play" : format(v ?? 0, line)}`;
        })
        .join(". ")}.`;

  const picks = axisPicks(data, plotWidth, scrollable);
  const allHidden = !empty && visible.length === 0;
  const tipX = reduced ? tipTargetX : tipSpringX,
    tipY = reduced ? tipTargetY : tipSpringY;

  const computedMinWidth = scrollable
    ? `${(data.length - 1) * (minPointWidth ?? 72) + padX * 2}px`
    : undefined;

  // Sort tooltip rows by value desc (non-null first) when multiple series are shown for quick reading
  const activeDatum = reading ?? data[last];
  const tooltipSeries =
    visible.length > 1 && activeDatum
      ? [...visible].sort((a, b) => {
          const va = activeDatum.values[a.key];
          const vb = activeDatum.values[b.key];
          if (va === null && vb === null) return 0;
          if (va === null) return 1;
          if (vb === null) return -1;
          return (vb ?? 0) - (va ?? 0);
        })
      : visible;

  return (
    <figure
      ref={figure}
      className={[styles.figure, className].filter(Boolean).join(" ")}
      aria-label={label}
      aria-busy={loading || undefined}
    >
      {showLegend && (
        <div className={styles.legend} role="group" aria-label={`${label} series`}>
          {series.map((line, at) => (
            <button
              key={line.key}
              type="button"
              className={styles.toggle}
              aria-pressed={!hidden.includes(line.key)}
              onClick={() => toggle(line.key)}
              style={{ "--series": colorOf(line, at) } as CSSProperties}
            >
              <span className={styles.swatch} data-dashed={line.dashed || undefined} aria-hidden="true" />
              <span className={styles.toggleLabel}>{line.label}</span>
            </button>
          ))}
        </div>
      )}

      <div
        className={styles.frame}
        data-scrubbing={scrubbing || undefined}
        data-loading={loading || undefined}
      >
        <div ref={scroller} className={styles.scroller} onScroll={() => { if (scrubbing) paint(); }}>
          <div className={styles.chart} style={{ width: scrollable ? `max(100%, ${computedMinWidth})` : "100%" }}>
            <div
              ref={plot}
              className={[styles.plot, scrollable ? styles.plotScrollable : ""].filter(Boolean).join(" ")}
              style={{ height }}
              role="slider"
              tabIndex={empty ? -1 : 0}
              aria-label={`${label}, explore by ${categoryLabel.toLowerCase()}`}
              aria-orientation="horizontal"
              aria-valuemin={1}
              aria-valuemax={Math.max(1, data.length)}
              aria-valuenow={(index ?? last) + 1}
              aria-valuetext={valueText}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(event) => {
                if (event.pointerType !== "mouse" && !scrollable) setActive(null);
              }}
              onPointerCancel={() => setActive(null)}
              onPointerLeave={(event) => {
                if (event.pointerType === "mouse") setActive(null);
              }}
              onKeyDown={onKeyDown}
              onBlur={() => setActive(null)}
              onFocus={(event) => {
                if (event.currentTarget.matches(":focus-visible") && !empty) {
                  setActive((current) => current ?? last);
                }
              }}
            >
              <svg className={styles.svg} width="100%" height={height} aria-hidden="true" focusable="false">
                <defs>
                  <clipPath id={`${uid}-draw`} clipPathUnits="userSpaceOnUse">
                    <rect ref={clip} x={-8} y={-24} width={0} height={height + 40} />
                  </clipPath>
                </defs>
                <AnimatePresence initial={false}>
                  {steady.ticks.slice(1).map((value) => (
                    <Gridline key={value} value={value} scale={scale} height={height} />
                  ))}
                </AnimatePresence>
                <line className={styles.baseline} x1={0} x2="100%" y1={height - 0.5} y2={height - 0.5} />
                <line ref={crosshair} className={styles.crosshair} y1={TOP - 6} y2={height} />

                <g className={styles.series} clipPath={`url(#${uid}-draw)`}>
                  {series.map((line, at) => {
                    const target = targets.get(line.key);
                    return (
                      <g
                        key={line.key}
                        ref={(node) => {
                          if (node) groups.current.set(line.key, node);
                          else groups.current.delete(line.key);
                        }}
                        style={{ "--series": colorOf(line, at) } as CSSProperties}
                      >
                        {(line.area ?? (at === 0 && series.length === 1)) && (
                          <path
                            ref={(node) => {
                              if (node) areas.current.set(line.key, node);
                              else areas.current.delete(line.key);
                            }}
                            className={styles.area}
                          />
                        )}
                        <path
                          ref={(node) => {
                            if (node) lines.current.set(line.key, node);
                            else lines.current.delete(line.key);
                          }}
                          className={styles.line}
                          data-dashed={line.dashed || undefined}
                        />
                        {/* Isolated single-day markers in gapped mode */}
                        <g
                          ref={(node) => {
                            if (node) singleDots.current.set(line.key, node);
                            else singleDots.current.delete(line.key);
                          }}
                        >
                          {(target?.singles ?? []).map((idx) => (
                            <circle
                              key={`single-${line.key}-${idx}`}
                              r={3.5}
                              fill={colorOf(line, at)}
                              stroke="var(--surface)"
                              strokeWidth={2}
                            />
                          ))}
                        </g>
                        {/* Optional persistent node dots & value labels (used on Profile Trajectory) */}
                        {showDots && (
                          <g
                            ref={(node) => {
                              if (node) staticDots.current.set(line.key, node);
                              else staticDots.current.delete(line.key);
                            }}
                          >
                            {data.map((datum, dIdx) => {
                              const rawVal = datum.values[line.key];
                              const overrideColor = datum.dotColors?.[line.key];
                              const fill = overrideColor || colorOf(line, at);
                              return (
                                <g key={`node-${line.key}-${datum.key}`} data-node={dIdx}>
                                  <circle
                                    className={styles.staticDot}
                                    r={overrideColor ? 5 : 3.5}
                                    fill={fill}
                                  />
                                  {showValues && rawVal !== null && rawVal !== undefined && (
                                    <text className={styles.staticValue}>
                                      {formatValue ? formatValue(rawVal, line) : grouped.format(rawVal)}
                                    </text>
                                  )}
                                </g>
                              );
                            })}
                          </g>
                        )}
                      </g>
                    );
                  })}
                </g>

                {series.map((line, at) => (
                  <circle
                    key={line.key}
                    ref={(node) => {
                      if (node) dots.current.set(line.key, node);
                      else dots.current.delete(line.key);
                    }}
                    className={styles.dot}
                    r={4.5}
                    data-hidden={hidden.includes(line.key) || undefined}
                    style={{ "--series": colorOf(line, at) } as CSSProperties}
                  />
                ))}
              </svg>

              <motion.div ref={tip} className={styles.tooltip} style={{ x: tipX, y: tipY }} aria-hidden="true">
                <p className={styles.tipTitle}>{activeDatum?.label ?? ""}</p>
                {tooltipSeries.map((line) => {
                  const val = activeDatum?.values[line.key];
                  const isGap = val === null;
                  return (
                    <p
                      key={line.key}
                      className={[styles.tipRow, isGap ? styles.tipRowMuted : ""].filter(Boolean).join(" ")}
                      style={{ "--series": colorOf(line, series.indexOf(line)) } as CSSProperties}
                    >
                      <span className={styles.tipSwatch} data-dashed={line.dashed || undefined} />
                      <span className={styles.tipName}>{line.label}</span>
                      <span className={styles.tipValue}>
                        {isGap ? "—" : format(val ?? 0, line)}
                      </span>
                    </p>
                  );
                })}
              </motion.div>

              <AnimatePresence initial={false}>
                {(empty || allHidden) && !loading && (
                  <motion.p
                    key={empty ? "empty" : "hidden"}
                    className={styles.message}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: fadeFast }}
                  >
                    {empty ? emptyLabel : "Select a player to show"}
                  </motion.p>
                )}
                {loading && empty && (
                  <motion.span
                    key="skeleton"
                    className={styles.skeleton}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: fadeFast }}
                    aria-hidden="true"
                  />
                )}
              </AnimatePresence>
            </div>

            <div className={styles.axis} aria-hidden="true">
              <AnimatePresence initial={false}>
                {picks.map((at) => {
                  const share = last > 0 ? at / last : 0.5;
                  const innerStyle = scrollable
                    ? { left: `calc(${padX}px + (100% - ${padX * 2}px) * ${share})`, translateX: "-50%" }
                    : { left: `${share * 100}%`, translateX: `${-share * 100}%` };
                  return (
                    <motion.span
                      key={`${data[at]!.key}:${data[at]!.axisLabel}`}
                      className={styles.axisLabel}
                      style={innerStyle}
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0, transition: fadeFast }}
                      transition={{ duration: duration.standard, ease: [...ease.standard] }}
                    >
                      {data[at]!.axisLabel}
                    </motion.span>
                  );
                })}
              </AnimatePresence>
            </div>
          </div>
        </div>

        {/* Fixed Y-axis gutter outside horizontal scroll container */}
        <div className={styles.gutter} style={{ height }} aria-hidden="true">
          <AnimatePresence initial={false}>
            {steady.ticks.map((value) => (
              <TickLabel key={value} value={value} scale={scale} height={height} format={formatTick} />
            ))}
          </AnimatePresence>
        </div>
      </div>

      <p className={styles.srOnly}>{summary}</p>
      {!empty && (
        <div className={styles.srOnly}>
          <table>
            <caption>{label}</caption>
            <thead>
              <tr>
                <th scope="col">{categoryLabel}</th>
                {series.map((line) => (
                  <th key={line.key} scope="col">
                    {line.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((item) => (
                <tr key={item.key}>
                  <th scope="row">{item.label}</th>
                  {series.map((line) => {
                    const v = item.values[line.key];
                    return <td key={line.key}>{v === null ? "—" : format(v ?? 0, line)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className={styles.srOnly} aria-live="polite" aria-atomic="true">
        {loading ? "Loading" : ""}
      </p>
    </figure>
  );
}

export default LineChart;
