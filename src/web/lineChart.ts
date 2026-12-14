/** One series of a chart: a numeric field of the daily statistics, drawn in a `--viz-<color>` colour. */
export interface ChartSeries {
  key: string;
  label: string;
  color: string;
}

/** A chart card of the dashboard's Activity section. */
export interface ChartConfig {
  id: string;
  title: string;
  type?: 'line' | 'bar' | 'stacked';
  /** Points are UTC days (YYYY-MM-DD, the default) or hours (ISO start of the hour, shown in the time zone `zone`). */
  unit?: 'day' | 'hour';
  series: ChartSeries[];
  [key: string]: unknown;
}

/** One point of a chart: the UTC date (or hour) and the counters the series read. */
export type ChartDay = { date: string } & Record<string, unknown>;

/** The Alpine magics and x-ref elements a chart uses. */
interface ChartMagics {
  $watch<K extends keyof LineChart & string>(property: K, callback: (value: LineChart[K], previous: LineChart[K]) => void): void;
  $nextTick(callback?: () => void): Promise<void>;
  $refs: { wrap?: HTMLElement; svg?: SVGSVGElement };
}

type ChartMembers = ReturnType<typeof chartMembers>;

/** The x-data object of one chart (`x-data="lineChart(chart)"`). */
export interface LineChart extends ChartMembers, ChartMagics {}

// Reusable line chart for the dashboard "Activity" section. Geometry comes from `days`
// (kept in sync by the template via x-effect); the SVG is built with createElementNS because
// Alpine templates do not render inside <svg>. All text goes through textContent.
export function lineChart(config: ChartConfig): LineChart {
  return chartMembers(config) as LineChart;
}

function chartMembers(config: ChartConfig) {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MARGIN = { top: 12, right: 36, bottom: 28, left: 40 };
  const HEIGHT = 150;
  const integer = new Intl.NumberFormat('en-US');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact' });
  const format = (value: number, scaleTop: number) => (scaleTop >= 10000 ? compact : integer).format(value);

  // Round the axis maximum up to a clean step so there are about four intervals starting at 0.
  function niceScale(max: number) {
    const raw = Math.max(max, 1) / 4;
    const magnitude = Math.pow(10, Math.floor(Math.log10(raw)));
    const normalized = raw / magnitude;
    const step = Math.max(1, (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude);
    const top = Math.ceil(Math.max(max, 1) / step) * step;
    const ticks: number[] = [];
    for (let v = 0; v <= top; v += step) ticks.push(v);
    return { top, ticks };
  }

  function node(name: string, attrs: Record<string, string | number>, parent?: Element, text?: string) {
    const el = document.createElementNS(SVG_NS, name);
    for (const key of Object.keys(attrs || {})) el.setAttribute(key, String(attrs[key]));
    if (text !== undefined) el.textContent = text;
    if (parent) parent.appendChild(el);
    return el;
  }

  // Inline styles go through CSSOM: the Content Security Policy blocks style attributes.
  function paint(el: SVGElement, styles: Record<string, string>) {
    for (const key of Object.keys(styles)) el.style.setProperty(key, styles[key]);
    return el;
  }

  return {
    config,
    kind: config.type || 'line',
    days: [] as ChartDay[],
    /** The dashboard's Local/UTC choice for hourly points (`setZone`); daily points are always UTC days. */
    zone: 'local' as 'local' | 'utc',
    width: 520,
    height: HEIGHT,
    active: null as number | null,
    announcement: '',
    showTable: false,
    observer: null as ResizeObserver | null,
    crosshair: null as SVGElement | null,
    activeMarkers: [] as Array<{ marker: SVGElement; series: ChartSeries }>,

    init(): void {
      void this.$nextTick(() => {
        const wrap = this.$refs.wrap;
        if (!wrap) return;
        this.width = Math.max(Math.round(wrap.clientWidth), 160);
        if (window.ResizeObserver) {
          this.observer = new ResizeObserver(() => {
            const next = Math.max(Math.round(wrap.clientWidth), 160);
            if (next !== this.width) this.width = next;
          });
          this.observer.observe(wrap);
        }
      });
      this.$watch('days', () => { this.active = null; void this.$nextTick(() => this.draw()); });
      this.$watch('width', () => { void this.$nextTick(() => this.draw()); });
      this.$watch('active', () => this.paintActive());
    },

    destroy(): void { if (this.observer) this.observer.disconnect(); },

    /** Called from the chart's x-effect with the dashboard's `timeZone`; a change redraws the axis labels. */
    setZone(zone: string): void {
      const next = zone === 'utc' ? 'utc' : 'local';
      if (next === this.zone) return;
      this.zone = next;
      void this.$nextTick(() => this.draw());
    },

    get hasData(): boolean {
      return this.days.some(day => this.config.series.some(s => Number(day[s.key]) > 0));
    },
    get scale(): { top: number; ticks: number[] } {
      const max = this.kind === 'stacked'
        ? Math.max(0, ...this.days.map((_, i) => this.totalAt(i)))
        : Math.max(0, ...this.days.flatMap(day => this.config.series.map(s => Number(day[s.key]) || 0)));
      return niceScale(max);
    },
    get plotWidth(): number { return this.width - MARGIN.left - MARGIN.right; },
    get plotHeight(): number { return this.height - MARGIN.top - MARGIN.bottom; },
    get summary(): string {
      if (!this.days.length) return this.config.title;
      const hourly = this.config.unit === 'hour';
      const first = hourly ? this.longDate(0) : this.days[0].date;
      const last = hourly ? this.longDate(this.days.length - 1) : this.days[this.days.length - 1].date;
      const totals = this.config.series.map(s => `${s.label} total ${integer.format(this.days.reduce((sum, d) => sum + (Number(d[s.key]) || 0), 0))}`);
      return `${this.config.title}. ${this.kind === 'line' ? 'Line' : this.kind === 'stacked' ? 'Stacked bar' : 'Bar'} chart, ${this.days.length} ${hourly ? 'hours' : 'days'} from ${first} to ${last}. ${totals.join(', ')}.`;
    },
    /** The tooltip's position beside the active point, bound as an object `:style` (empty when no point is active). */
    get tipStyle(): Partial<Pick<CSSStyleDeclaration, 'left' | 'right'>> {
      if (this.active === null) return {};
      const x = this.x(this.active);
      return x > this.width / 2 ? { right: `${Math.round(this.width - x + 12)}px` } : { left: `${Math.round(x + 12)}px` };
    },

    // Bar charts centre each bar in an equal band; lines run from edge to edge of the plot.
    get band(): number { return this.plotWidth / Math.max(this.days.length, 1); },
    totalAt(i: number): number {
      const day = this.days[i];
      return day ? this.config.series.reduce((sum, s) => sum + (Number(day[s.key]) || 0), 0) : 0;
    },
    totalText(i: number): string { return integer.format(this.totalAt(i)); },
    x(i: number): number {
      const n = this.days.length;
      if (this.kind !== 'line') return MARGIN.left + this.band * (i + 0.5);
      return MARGIN.left + (n > 1 ? (this.plotWidth * i) / (n - 1) : this.plotWidth / 2);
    },
    y(value: number): number { return MARGIN.top + this.plotHeight * (1 - value / this.scale.top); },
    shortDate(date: string): string {
      if (this.config.unit === 'hour') return new Date(date).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: this.zone === 'utc' ? 'UTC' : undefined });
      return date.slice(5, 7) + '/' + date.slice(8, 10);
    },
    longDate(i: number): string {
      const day = this.days[i];
      if (!day) return '';
      if (this.config.unit === 'hour') return new Date(day.date).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: this.zone === 'utc' ? 'UTC' : undefined });
      const [yy, mm, dd] = day.date.split('-').map(Number);
      return new Date(Date.UTC(yy, mm - 1, dd)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    },
    valueAt(series: ChartSeries, i: number): string {
      const day = this.days[i];
      return day ? integer.format(Number(day[series.key]) || 0) : '';
    },

    draw(): void {
      const svg = this.$refs.svg;
      if (!svg) return;
      svg.replaceChildren();
      this.crosshair = null;
      this.activeMarkers = [];
      const n = this.days.length;
      if (!n || !this.hasData) return;
      const { top, ticks } = this.scale;
      const left = MARGIN.left;
      const right = this.width - MARGIN.right;
      const baseline = this.y(0);

      // Gridlines and y-axis ticks (zero is the axis line).
      for (const tick of ticks) {
        const y = this.y(tick);
        node('line', { x1: left, x2: right, y1: y, y2: y, class: tick === 0 ? 'viz-axis' : 'viz-grid' }, svg);
        node('text', { x: left - 8, y: y + 4, 'text-anchor': 'end', class: 'viz-tick' }, svg, format(tick, top));
      }

      // X-axis date ticks counted back from the latest day so labels never collide.
      const gap = this.kind !== 'line' ? this.band : n > 1 ? this.plotWidth / (n - 1) : this.plotWidth;
      const every = Math.max(1, Math.ceil(48 / gap));
      for (let i = n - 1; i >= 0; i -= every) {
        node('text', { x: this.x(i), y: baseline + 18, 'text-anchor': 'middle', class: 'viz-tick' }, svg, this.shortDate(this.days[i].date));
      }

      if (this.kind === 'line') {
        this.crosshair = node('line', { y1: MARGIN.top, y2: baseline, class: 'viz-crosshair', visibility: 'hidden' }, svg);
      } else {
        // Hover band behind the bars; only its opacity-level fill changes, bars never resize.
        this.crosshair = node('rect', { y: MARGIN.top, height: baseline - MARGIN.top, width: this.band, class: 'viz-band', visibility: 'hidden' }, svg);
        this.drawBars(svg, baseline);
      }

      // Lines, then markers (each with a 2px ring in the surface colour).
      const placedLabels: number[] = [];
      for (const s of (this.kind === 'line' ? this.config.series : [])) {
        const color = `var(--viz-${s.color})`;
        const points = this.days.map((day, i): [number, number] => [this.x(i), this.y(Number(day[s.key]) || 0)]);
        paint(node('path', {
          d: points.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' '),
          fill: 'none', 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round'
        }, svg), { stroke: color });
        for (const [px, py] of (gap >= 14 ? points : [])) {
          paint(node('circle', { cx: px, cy: py, r: 4, 'stroke-width': 2 }, svg), { fill: color, stroke: 'rgb(var(--card))' });
        }
        // Direct label at the line end; skipped when it would collide with an earlier label.
        const [lx, ly] = points[n - 1];
        if (placedLabels.every(y => Math.abs(y - ly) >= 13)) {
          placedLabels.push(ly);
          node('text', { x: lx + 10, y: ly + 4, class: 'viz-end-label' }, svg, format(Number(this.days[n - 1][s.key]) || 0, top));
        }
        const marker = paint(node('circle', { r: 6, 'stroke-width': 2, visibility: 'hidden' }, svg), { fill: color, stroke: 'rgb(var(--card))' });
        this.activeMarkers.push({ marker, series: s });
      }

      // One transparent hit column per day, wider than the marks.
      for (let i = 0; i < n; i++) {
        const half = gap / 2;
        const x0 = Math.max(0, this.x(i) - half);
        const x1 = Math.min(this.width, this.x(i) + half);
        const hit = node('rect', { x: x0, y: 0, width: Math.max(x1 - x0, 1), height: this.height, fill: 'transparent' }, svg);
        hit.addEventListener('pointerenter', () => { this.active = i; });
        hit.addEventListener('pointermove', () => { if (this.active !== i) this.active = i; });
      }
      this.paintActive();
    },

    // One bar per day (stacked: series bottom to top). Only the top segment gets the 2px corner radius.
    drawBars(svg: SVGSVGElement, _baseline: number): void {
      const barWidth = Math.max(Math.min(this.band - 4, 48), 1);
      const stacked = this.kind === 'stacked';
      const radius = Math.min(2, barWidth / 2);
      this.days.forEach((day, i) => {
        const x0 = this.x(i) - barWidth / 2;
        const values = this.config.series.map(s => Number(day[s.key]) || 0);
        const lastIndex = stacked ? values.map(v => v > 0).lastIndexOf(true) : 0;
        let acc = 0;
        this.config.series.forEach((s, k) => {
          const v = values[k];
          if (v <= 0) return;
          const yTop = this.y(stacked ? acc + v : v);
          const yBottom = this.y(stacked ? acc : 0);
          acc += v;
          const h = Math.max(yBottom - yTop, 1);
          const r = (!stacked || k === lastIndex) ? Math.min(radius, h) : 0;
          const d = `M${x0} ${yBottom}V${yBottom - h + r}` + (r ? `Q${x0} ${yBottom - h} ${x0 + r} ${yBottom - h}H${x0 + barWidth - r}Q${x0 + barWidth} ${yBottom - h} ${x0 + barWidth} ${yBottom - h + r}` : `H${x0 + barWidth}`) + `V${yBottom}Z`;
          paint(node('path', { d }, svg), stacked ? { fill: `var(--viz-${s.color})`, stroke: 'rgb(var(--card))', 'stroke-width': '1' } : { fill: `var(--viz-${s.color})` });
        });
      });
    },

    paintActive(): void {
      if (!this.crosshair) return;
      const i = this.active;
      this.crosshair.setAttribute('visibility', i === null ? 'hidden' : 'visible');
      if (this.kind !== 'line') {
        if (i !== null) this.crosshair.setAttribute('x', String(MARGIN.left + this.band * i));
        return;
      }
      for (const { marker, series } of this.activeMarkers) {
        marker.setAttribute('visibility', i === null ? 'hidden' : 'visible');
        if (i === null) continue;
        marker.setAttribute('cx', String(this.x(i)));
        marker.setAttribute('cy', String(this.y(Number(this.days[i][series.key]) || 0)));
      }
      // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- kept as written
      if (i !== null) this.crosshair.setAttribute('x1', String(this.x(i))), this.crosshair.setAttribute('x2', String(this.x(i)));
    },

    clearActive(): void { this.active = null; this.announcement = ''; },

    onFocus(event: FocusEvent): void {
      if (this.active === null && (event.target as Element).matches(':focus-visible')) this.moveTo(this.days.length - 1);
    },

    moveTo(i: number): void {
      this.active = Math.min(Math.max(i, 0), this.days.length - 1);
      this.announcement = this.longDate(this.active) + ': ' + this.config.series.map(s => `${this.valueAt(s, this.active!)} ${s.label}`).join(', ') + (this.kind === 'stacked' ? `, ${this.totalText(this.active)} total` : '');
    },

    onKey(event: KeyboardEvent): void {
      const last = this.days.length - 1;
      const current = this.active === null ? last : this.active;
      const next = ({ ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: last } as Record<string, number | undefined>)[event.key];
      if (event.key === 'Escape') { this.clearActive(); return; }
      if (next === undefined) return;
      event.preventDefault();
      this.moveTo(this.active === null && event.key.startsWith('Arrow') ? last : next);
    }
  } satisfies ThisType<LineChart>;
}
