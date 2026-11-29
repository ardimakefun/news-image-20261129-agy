// Sunday, 29 November 2026 — The World Chronicle Broadsheet
// Pure Node 22 standard-library vector & PNG renderer (zero external dependencies, deterministic output)

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

const WIDTH = 1024;
const HEIGHT = 1024;

type RGBA = readonly [number, number, number, number];

interface GradientStop {
  readonly offset: number;
  readonly color: RGBA;
}

type Paint =
  | { readonly kind: 'solid'; readonly color: RGBA }
  | {
      readonly kind: 'linear';
      readonly x0: number;
      readonly y0: number;
      readonly x1: number;
      readonly y1: number;
      readonly stops: readonly GradientStop[];
    }
  | {
      readonly kind: 'radial';
      readonly cx: number;
      readonly cy: number;
      readonly r: number;
      readonly stops: readonly GradientStop[];
    };

type PathCmd =
  | { readonly op: 'M'; readonly x: number; readonly y: number }
  | { readonly op: 'L'; readonly x: number; readonly y: number }
  | { readonly op: 'Q'; readonly cx: number; readonly cy: number; readonly x: number; readonly y: number }
  | {
      readonly op: 'C';
      readonly cx1: number;
      readonly cy1: number;
      readonly cx2: number;
      readonly cy2: number;
      readonly x: number;
      readonly y: number;
    }
  | { readonly op: 'Z' };

interface PolyEdge {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  dir: number;
}

interface ClipBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
}

function hex(code: string, alpha = 255): RGBA {
  const clean = code.startsWith('#') ? code.slice(1) : code;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const a = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) : alpha;
  return [r, g, b, a];
}

function solid(color: RGBA): Paint {
  return { kind: 'solid', color };
}

function linGrad(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly [number, RGBA][],
): Paint {
  return {
    kind: 'linear',
    x0,
    y0,
    x1,
    y1,
    stops: stops.map(([offset, color]) => ({ offset, color })),
  };
}

function radGrad(cx: number, cy: number, r: number, stops: readonly [number, RGBA][]): Paint {
  return {
    kind: 'radial',
    cx,
    cy,
    r,
    stops: stops.map(([offset, color]) => ({ offset, color })),
  };
}

function sampleStops(stops: readonly GradientStop[], tRaw: number): RGBA {
  const t = clamp01(tRaw);
  if (t <= stops[0]!.offset) return stops[0]!.color;
  const last = stops[stops.length - 1]!;
  if (t >= last.offset) return last.color;
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (t >= a.offset && t <= b.offset) {
      const span = b.offset - a.offset;
      const u = span <= 1e-6 ? 0 : (t - a.offset) / span;
      return [
        a.color[0] + (b.color[0] - a.color[0]) * u,
        a.color[1] + (b.color[1] - a.color[1]) * u,
        a.color[2] + (b.color[2] - a.color[2]) * u,
        a.color[3] + (b.color[3] - a.color[3]) * u,
      ];
    }
  }
  return last.color;
}

function samplePaint(paint: Paint, x: number, y: number): RGBA {
  if (paint.kind === 'solid') return paint.color;
  if (paint.kind === 'linear') {
    const dx = paint.x1 - paint.x0;
    const dy = paint.y1 - paint.y0;
    const len2 = dx * dx + dy * dy;
    const t = len2 < 1e-6 ? 0 : ((x - paint.x0) * dx + (y - paint.y0) * dy) / len2;
    return sampleStops(paint.stops, t);
  }
  const dx = x - paint.cx;
  const dy = y - paint.cy;
  const t = paint.r < 1e-6 ? 0 : Math.sqrt(dx * dx + dy * dy) / paint.r;
  return sampleStops(paint.stops, t);
}

class PathBuilder {
  readonly cmds: PathCmd[] = [];

  moveTo(x: number, y: number): this {
    this.cmds.push({ op: 'M', x, y });
    return this;
  }

  lineTo(x: number, y: number): this {
    this.cmds.push({ op: 'L', x, y });
    return this;
  }

  quadTo(cx: number, cy: number, x: number, y: number): this {
    this.cmds.push({ op: 'Q', cx, cy, x, y });
    return this;
  }

  cubicTo(cx1: number, cy1: number, cx2: number, cy2: number, x: number, y: number): this {
    this.cmds.push({ op: 'C', cx1, cy1, cx2, cy2, x, y });
    return this;
  }

  close(): this {
    this.cmds.push({ op: 'Z' });
    return this;
  }

  rect(x: number, y: number, w: number, h: number): this {
    return this.moveTo(x, y)
      .lineTo(x + w, y)
      .lineTo(x + w, y + h)
      .lineTo(x, y + h)
      .close();
  }

  roundRect(x: number, y: number, w: number, h: number, rRaw: number): this {
    const r = Math.max(0, Math.min(rRaw, w * 0.5, h * 0.5));
    if (r <= 0.01) return this.rect(x, y, w, h);
    const k = r * 0.5522847498;
    return this.moveTo(x + r, y)
      .lineTo(x + w - r, y)
      .cubicTo(x + w - r + k, y, x + w, y + r - k, x + w, y + r)
      .lineTo(x + w, y + h - r)
      .cubicTo(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h)
      .lineTo(x + r, y + h)
      .cubicTo(x + r - k, y + h, x, y + h - r + k, x, y + h - r)
      .lineTo(x, y + r)
      .cubicTo(x, y + r - k, x + r - k, y, x + r, y)
      .close();
  }

  ellipse(cx: number, cy: number, rx: number, ry: number): this {
    const kx = rx * 0.5522847498;
    const ky = ry * 0.5522847498;
    return this.moveTo(cx + rx, cy)
      .cubicTo(cx + rx, cy + ky, cx + kx, cy + ry, cx, cy + ry)
      .cubicTo(cx - kx, cy + ry, cx - rx, cy + ky, cx - rx, cy)
      .cubicTo(cx - rx, cy - ky, cx - kx, cy - ry, cx, cy - ry)
      .cubicTo(cx + kx, cy - ry, cx + rx, cy - ky, cx + rx, cy)
      .close();
  }

  circle(cx: number, cy: number, r: number): this {
    return this.ellipse(cx, cy, r, r);
  }

  polygon(pts: readonly [number, number][], closed = true): this {
    if (pts.length === 0) return this;
    this.moveTo(pts[0]![0], pts[0]![1]);
    for (let i = 1; i < pts.length; i++) this.lineTo(pts[i]![0], pts[i]![1]);
    if (closed) this.close();
    return this;
  }

  arc(cx: number, cy: number, rx: number, ry: number, startRad: number, endRad: number, move = true): this {
    const total = endRad - startRad;
    const segs = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI * 0.25)));
    const dt = total / segs;
    const k = (4 / 3) * Math.tan(dt / 4);
    let a = startRad;
    const x0 = cx + rx * Math.cos(a);
    const y0 = cy + ry * Math.sin(a);
    if (move) this.moveTo(x0, y0);
    else this.lineTo(x0, y0);
    for (let i = 0; i < segs; i++) {
      const a1 = a + dt;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      const ca1 = Math.cos(a1);
      const sa1 = Math.sin(a1);
      this.cubicTo(
        cx + rx * (ca - k * sa),
        cy + ry * (sa + k * ca),
        cx + rx * (ca1 + k * sa1),
        cy + ry * (sa1 - k * ca1),
        cx + rx * ca1,
        cy + ry * sa1,
      );
      a = a1;
    }
    return this;
  }
}

function flattenSubpaths(cmds: readonly PathCmd[], sx = 1, sy = 1, tx = 0, ty = 0, skew = 0): [number, number][][] {
  const subpaths: [number, number][][] = [];
  let cur: [number, number][] = [];
  let px = 0;
  let py = 0;
  let mx = 0;
  let my = 0;

  const mapPt = (x: number, y: number): [number, number] => [x * sx + y * skew + tx, y * sy + ty];

  const pushPt = (x: number, y: number): void => {
    const pt = mapPt(x, y);
    const prev = cur[cur.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-4 || Math.abs(prev[1] - pt[1]) > 1e-4) {
      cur.push(pt);
    }
  };

  for (const cmd of cmds) {
    if (cmd.op === 'M') {
      if (cur.length > 0) subpaths.push(cur);
      cur = [];
      px = cmd.x;
      py = cmd.y;
      mx = px;
      my = py;
      pushPt(px, py);
    } else if (cmd.op === 'L') {
      px = cmd.x;
      py = cmd.y;
      pushPt(px, py);
    } else if (cmd.op === 'Q') {
      const x0 = px;
      const y0 = py;
      const dist = Math.hypot(cmd.cx - x0, cmd.cy - y0) + Math.hypot(cmd.x - cmd.cx, cmd.y - cmd.cy);
      const steps = Math.max(6, Math.min(40, Math.ceil(dist * Math.max(sx, sy) * 0.55)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        pushPt(mt * mt * x0 + 2 * mt * t * cmd.cx + t * t * cmd.x, mt * mt * y0 + 2 * mt * t * cmd.cy + t * t * cmd.y);
      }
      px = cmd.x;
      py = cmd.y;
    } else if (cmd.op === 'C') {
      const x0 = px;
      const y0 = py;
      const dist =
        Math.hypot(cmd.cx1 - x0, cmd.cy1 - y0) +
        Math.hypot(cmd.cx2 - cmd.cx1, cmd.cy2 - cmd.cy1) +
        Math.hypot(cmd.x - cmd.cx2, cmd.y - cmd.cy2);
      const steps = Math.max(8, Math.min(56, Math.ceil(dist * Math.max(sx, sy) * 0.55)));
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const t2 = t * t;
        pushPt(
          mt2 * mt * x0 + 3 * mt2 * t * cmd.cx1 + 3 * mt * t2 * cmd.cx2 + t2 * t * cmd.x,
          mt2 * mt * y0 + 3 * mt2 * t * cmd.cy1 + 3 * mt * t2 * cmd.cy2 + t2 * t * cmd.y,
        );
      }
      px = cmd.x;
      py = cmd.y;
    } else if (cmd.op === 'Z') {
      if (cur.length > 0) {
        pushPt(mx, my);
        subpaths.push(cur);
      }
      cur = [];
      px = mx;
      py = my;
    }
  }
  if (cur.length > 0) subpaths.push(cur);
  return subpaths;
}

class Canvas2D {
  readonly width: number;
  readonly height: number;
  readonly buf: Uint8Array;
  private clipStack: ClipBox[] = [];

  constructor(width: number, height: number, bg: RGBA) {
    this.width = width;
    this.height = height;
    this.buf = new Uint8Array(width * height * 4);
    for (let i = 0; i < this.buf.length; i += 4) {
      this.buf[i] = bg[0];
      this.buf[i + 1] = bg[1];
      this.buf[i + 2] = bg[2];
      this.buf[i + 3] = 255;
    }
  }

  private currentClip(): ClipBox {
    if (this.clipStack.length === 0) return { x0: 0, y0: 0, x1: this.width, y1: this.height };
    return this.clipStack[this.clipStack.length - 1]!;
  }

  pushClip(x: number, y: number, w: number, h: number): void {
    const prev = this.currentClip();
    this.clipStack.push({
      x0: Math.max(prev.x0, Math.floor(x)),
      y0: Math.max(prev.y0, Math.floor(y)),
      x1: Math.min(prev.x1, Math.ceil(x + w)),
      y1: Math.min(prev.y1, Math.ceil(y + h)),
    });
  }

  popClip(): void {
    if (this.clipStack.length > 0) this.clipStack.pop();
  }

  blendPixel(idx: number, r: number, g: number, b: number, alpha01: number): void {
    if (alpha01 <= 0) return;
    if (alpha01 >= 0.999) {
      this.buf[idx] = clampByte(r);
      this.buf[idx + 1] = clampByte(g);
      this.buf[idx + 2] = clampByte(b);
      return;
    }
    const inv = 1 - alpha01;
    this.buf[idx] = clampByte(this.buf[idx]! * inv + r * alpha01);
    this.buf[idx + 1] = clampByte(this.buf[idx + 1]! * inv + g * alpha01);
    this.buf[idx + 2] = clampByte(this.buf[idx + 2]! * inv + b * alpha01);
  }

  fillRect(x: number, y: number, w: number, h: number, paint: Paint): void {
    const clip = this.currentClip();
    const x0 = Math.max(clip.x0, Math.floor(x));
    const y0 = Math.max(clip.y0, Math.floor(y));
    const x1 = Math.min(clip.x1, Math.ceil(x + w));
    const y1 = Math.min(clip.y1, Math.ceil(y + h));
    for (let py = y0; py < y1; py++) {
      const cy = py + 0.5;
      const covY = Math.min(py + 1, y + h) - Math.max(py, y);
      if (covY <= 0) continue;
      for (let px = x0; px < x1; px++) {
        const covX = Math.min(px + 1, x + w) - Math.max(px, x);
        if (covX <= 0) continue;
        const c = samplePaint(paint, px + 0.5, cy);
        this.blendPixel((py * this.width + px) * 4, c[0], c[1], c[2], (c[3] / 255) * covX * covY);
      }
    }
  }

  fillPath(path: PathBuilder, paint: Paint, ssaa = 4): void {
    this.fillSubpaths(flattenSubpaths(path.cmds), paint, ssaa);
  }

  fillSubpaths(subpaths: readonly [number, number][][], paint: Paint, ssaa = 4): void {
    const edges: PolyEdge[] = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const poly of subpaths) {
      if (poly.length < 3) continue;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        if (a[0] < minX) minX = a[0];
        if (a[0] > maxX) maxX = a[0];
        if (a[1] < minY) minY = a[1];
        if (a[1] > maxY) maxY = a[1];
        if (Math.abs(a[1] - b[1]) < 1e-6) continue;
        if (a[1] < b[1]) edges.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], dir: 1 });
        else edges.push({ x0: b[0], y0: b[1], x1: a[0], y1: a[1], dir: -1 });
      }
    }
    if (edges.length === 0) return;

    const clip = this.currentClip();
    const px0 = Math.max(clip.x0, Math.floor(minX));
    const py0 = Math.max(clip.y0, Math.floor(minY));
    const px1 = Math.min(clip.x1, Math.ceil(maxX));
    const py1 = Math.min(clip.y1, Math.ceil(maxY));
    if (px0 >= px1 || py0 >= py1) return;

    const spanW = px1 - px0;
    const covRow = new Float32Array(spanW);
    const xs: { x: number; dir: number }[] = [];

    for (let py = py0; py < py1; py++) {
      covRow.fill(0);
      for (let sy = 0; sy < ssaa; sy++) {
        const scanY = py + (sy + 0.5) / ssaa;
        xs.length = 0;
        for (let i = 0; i < edges.length; i++) {
          const e = edges[i]!;
          if (scanY >= e.y0 && scanY < e.y1) {
            xs.push({ x: e.x0 + ((scanY - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0), dir: e.dir });
          }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a.x - b.x);
        let wind = 0;
        let startX = 0;
        for (let i = 0; i < xs.length; i++) {
          const item = xs[i]!;
          const prevWind = wind;
          wind += item.dir;
          if (prevWind === 0 && wind !== 0) {
            startX = item.x;
          } else if (prevWind !== 0 && wind === 0) {
            const endX = item.x;
            if (endX <= px0 || startX >= px1) continue;
            const cStart = Math.max(px0, Math.floor(startX));
            const cEnd = Math.min(px1 - 1, Math.floor(endX));
            for (let px = cStart; px <= cEnd; px++) {
              const s = Math.max(startX, px);
              const e = Math.min(endX, px + 1);
              if (e > s) covRow[px - px0] += e - s;
            }
          }
        }
      }

      const rowOff = py * this.width;
      const cy = py + 0.5;
      for (let i = 0; i < spanW; i++) {
        const cov = covRow[i]! / ssaa;
        if (cov <= 0.002) continue;
        const px = px0 + i;
        const c = samplePaint(paint, px + 0.5, cy);
        this.blendPixel((rowOff + px) * 4, c[0], c[1], c[2], (c[3] / 255) * Math.min(1, cov));
      }
    }
  }

  strokePolyline(pts: readonly [number, number][], width: number, color: RGBA, dashed?: readonly [number, number]): void {
    if (pts.length < 2) return;
    const clip = this.currentClip();
    const half = width * 0.5;
    const aa = 0.75;
    const segs: [number, number, number, number, number, number][] = [];
    let cum = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const x0 = pts[i]![0];
      const y0 = pts[i]![1];
      const x1 = pts[i + 1]![0];
      const y1 = pts[i + 1]![1];
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (len > 1e-5) {
        segs.push([x0, y0, x1, y1, len, cum]);
        cum += len;
      }
    }
    if (segs.length === 0) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const pad = half + 1.5;
    const bx0 = Math.max(clip.x0, Math.floor(minX - pad));
    const by0 = Math.max(clip.y0, Math.floor(minY - pad));
    const bx1 = Math.min(clip.x1, Math.ceil(maxX + pad));
    const by1 = Math.min(clip.y1, Math.ceil(maxY + pad));
    const baseAlpha = color[3] / 255;

    for (let py = by0; py < by1; py++) {
      const cy = py + 0.5;
      const rowOff = py * this.width;
      for (let px = bx0; px < bx1; px++) {
        const cx = px + 0.5;
        let bestD = Infinity;
        for (let s = 0; s < segs.length; s++) {
          const [x0, y0, x1, y1, len, startDist] = segs[s]!;
          const vx = x1 - x0;
          const vy = y1 - y0;
          const t = clamp01(((cx - x0) * vx + (cy - y0) * vy) / (len * len));
          if (dashed) {
            const period = dashed[0] + dashed[1];
            const pos = (startDist + t * len) % period;
            if (pos > dashed[0]) continue;
          }
          const d = Math.hypot(cx - (x0 + t * vx), cy - (y0 + t * vy));
          if (d < bestD) bestD = d;
        }
        if (bestD < half + aa) {
          const cov = bestD <= half - aa ? 1 : clamp01((half + aa - bestD) / (2 * aa));
          this.blendPixel((rowOff + px) * 4, color[0], color[1], color[2], baseAlpha * cov);
        }
      }
    }
  }

  strokePath(path: PathBuilder, width: number, color: RGBA, dashed?: readonly [number, number]): void {
    for (const sub of flattenSubpaths(path.cmds)) {
      this.strokePolyline(sub, width, color, dashed);
    }
  }

  line(x0: number, y0: number, x1: number, y1: number, width: number, color: RGBA, dashed?: readonly [number, number]): void {
    this.strokePolyline([[x0, y0], [x1, y1]], width, color, dashed);
  }

  fillRoundRect(x: number, y: number, w: number, h: number, r: number, paint: Paint): void {
    this.fillPath(new PathBuilder().roundRect(x, y, w, h, r), paint, 4);
  }

  strokeRoundRect(x: number, y: number, w: number, h: number, r: number, width: number, color: RGBA): void {
    this.strokePath(new PathBuilder().roundRect(x, y, w, h, r), width, color);
  }

  fillCircle(cx: number, cy: number, r: number, paint: Paint): void {
    if (paint.kind === 'solid') {
      const clip = this.currentClip();
      const bx0 = Math.max(clip.x0, Math.floor(cx - r - 1));
      const by0 = Math.max(clip.y0, Math.floor(cy - r - 1));
      const bx1 = Math.min(clip.x1, Math.ceil(cx + r + 1));
      const by1 = Math.min(clip.y1, Math.ceil(cy + r + 1));
      const c = paint.color;
      const a0 = c[3] / 255;
      for (let py = by0; py < by1; py++) {
        const dy = py + 0.5 - cy;
        const rowOff = py * this.width;
        for (let px = bx0; px < bx1; px++) {
          const dx = px + 0.5 - cx;
          const d = Math.sqrt(dx * dx + dy * dy);
          if (d < r + 0.75) {
            const cov = d <= r - 0.75 ? 1 : clamp01((r + 0.75 - d) / 1.5);
            this.blendPixel((rowOff + px) * 4, c[0], c[1], c[2], a0 * cov);
          }
        }
      }
      return;
    }
    this.fillPath(new PathBuilder().circle(cx, cy, r), paint, 4);
  }
}

// ---------- Upgraded 4-Phase Subpixel Vector Typography Engine ----------

interface GlyphDef {
  readonly adv: number;
  readonly draw: (p: PathBuilder, w: number, bold: boolean, serif: boolean) => void;
}

function addEllipticalArcStroke(
  p: PathBuilder,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  swx: number,
  swy: number,
  a0: number,
  a1: number,
): void {
  const steps = 32;
  const outer: [number, number][] = [];
  const inner: [number, number][] = [];
  const irx = Math.max(1, rx - swx);
  const iry = Math.max(1, ry - swy);
  for (let i = 0; i <= steps; i++) {
    const a = a0 + ((a1 - a0) * i) / steps;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    outer.push([cx + rx * ca, cy + ry * sa]);
    inner.push([cx + irx * ca, cy + iry * sa]);
  }
  p.moveTo(outer[0]![0], outer[0]![1]);
  for (let i = 1; i < outer.length; i++) p.lineTo(outer[i]![0], outer[i]![1]);
  for (let i = inner.length - 1; i >= 0; i--) p.lineTo(inner[i]![0], inner[i]![1]);
  p.close();
}

function addBezierRibbon(
  p: PathBuilder,
  x0: number,
  y0: number,
  cx1: number,
  cy1: number,
  cx2: number,
  cy2: number,
  x1: number,
  y1: number,
  wStart: number,
  wEnd = wStart,
): void {
  const steps = 28;
  const pts: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    pts.push([
      mt2 * mt * x0 + 3 * mt2 * t * cx1 + 3 * mt * t2 * cx2 + t2 * t * x1,
      mt2 * mt * y0 + 3 * mt2 * t * cy1 + 3 * mt * t2 * cy2 + t2 * t * y1,
    ]);
  }
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)]!;
    const next = pts[Math.min(pts.length - 1, i + 1)]!;
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    const hw = (wStart + (wEnd - wStart) * (i / steps)) * 0.5;
    const nx = (dy / len) * hw;
    const ny = (-dx / len) * hw;
    const cur = pts[i]!;
    left.push([cur[0] + nx, cur[1] + ny]);
    right.push([cur[0] - nx, cur[1] - ny]);
  }
  p.moveTo(left[0]![0], left[0]![1]);
  for (let i = 1; i < left.length; i++) p.lineTo(left[i]![0], left[i]![1]);
  for (let i = right.length - 1; i >= 0; i--) p.lineTo(right[i]![0], right[i]![1]);
  p.close();
}

function addThickSegment(p: PathBuilder, x0: number, y0: number, x1: number, y1: number, w: number): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) return;
  const nx = (dy / len) * (w * 0.5);
  const ny = (-dx / len) * (w * 0.5);
  p.polygon([
    [x0 + nx, y0 + ny],
    [x1 + nx, y1 + ny],
    [x1 - nx, y1 - ny],
    [x0 - nx, y0 - ny],
  ]);
}

function addSerifV(
  p: PathBuilder,
  x: number,
  y0: number,
  y1: number,
  w: number,
  serif: boolean,
  topPad = 4,
  botPad = 4,
): void {
  p.rect(x, y0, w, y1 - y0);
  if (serif) {
    const sh = Math.max(2.4, w * 0.22);
    if (topPad > 0) {
      p.polygon([
        [x - topPad, y0],
        [x + w + topPad, y0],
        [x + w + topPad, y0 + sh * 0.55],
        [x + w + topPad * 0.25, y0 + sh * 1.35],
        [x - topPad * 0.25, y0 + sh * 1.35],
        [x - topPad, y0 + sh * 0.55],
      ]);
    }
    if (botPad > 0) {
      p.polygon([
        [x - botPad * 0.25, y1 - sh * 1.35],
        [x + w + botPad * 0.25, y1 - sh * 1.35],
        [x + w + botPad, y1 - sh * 0.55],
        [x + w + botPad, y1],
        [x - botPad, y1],
        [x - botPad, y1 - sh * 0.55],
      ]);
    }
  }
}

function addCrossbar(p: PathBuilder, x0: number, x1: number, y: number, h: number): void {
  p.rect(x0, y, x1 - x0, h);
}

const CAP_T = 8;
const X_T = 29;
const BASE = 78;
const DESC = 95;

const GLYPHS: Record<string, GlyphDef> = {
  ' ': { adv: 27, draw: () => {} },
  '.': {
    adv: 20,
    draw: (p, w) => {
      const r = Math.min(w * 0.54, 5.8);
      p.circle(10, BASE - r + 0.5, r);
    },
  },
  ',': {
    adv: 21,
    draw: (p, w) => {
      const r = Math.min(w * 0.52, 5.4);
      p.circle(10.5, BASE - r, r);
      p.polygon([[13, BASE - r], [15, BASE - 1], [10, BASE + 10.5], [6, BASE + 9.5], [9.5, BASE - 1]]);
    },
  },
  ':': {
    adv: 24,
    draw: (p, w) => {
      const r = Math.min(w * 0.56, 5.6);
      p.circle(12, X_T + 10, r);
      p.circle(12, BASE - r, r);
    },
  },
  ';': {
    adv: 25,
    draw: (p, w) => {
      const r = Math.min(w * 0.54, 5.6);
      p.circle(12.5, X_T + 10, r);
      p.circle(12.5, BASE - r, r);
      p.polygon([[12.5 + r * 0.8, BASE - r], [12.5, BASE + 10], [8, BASE + 10], [10.5, BASE - 1]]);
    },
  },
  '!': {
    adv: 25,
    draw: (p, w) => {
      const r = Math.min(w * 0.55, 5.6);
      p.polygon([[12.5 - w * 0.5, CAP_T], [12.5 + w * 0.5, CAP_T], [12.5 + w * 0.32, BASE - 18], [12.5 - w * 0.32, BASE - 18]]);
      p.circle(12.5, BASE - r, r);
    },
  },
  '?': {
    adv: 48,
    draw: (p, w) => {
      const h = w * 0.84;
      addEllipticalArcStroke(p, 24, 24, 18, 17, w * 0.92, h, Math.PI * 0.92, Math.PI * 2.28);
      p.polygon([[32, 39], [37.5, 39], [24 + w * 0.42, 58], [24 - w * 0.42, 58]]);
      p.circle(24, BASE - w * 0.52, w * 0.55);
    },
  },
  '-': { adv: 31, draw: (p, w) => addCrossbar(p, 5, 26, 48, w * 0.8) },
  '\u2013': { adv: 43, draw: (p, w) => addCrossbar(p, 4, 39, 48, w * 0.8) },
  '\u2014': { adv: 60, draw: (p, w) => addCrossbar(p, 4, 56, 48, w * 0.8) },
  '+': {
    adv: 50,
    draw: (p, w) => {
      addCrossbar(p, 7, 43, 45 - w * 0.4, w * 0.8);
      p.rect(25 - w * 0.4, 26, w * 0.8, 38);
    },
  },
  '/': { adv: 35, draw: (p, w) => addThickSegment(p, 7, BASE + 4, 28, CAP_T - 2, w * 0.82) },
  '(': {
    adv: 31,
    draw: (p, w) => addEllipticalArcStroke(p, 29, 47, 21, 43, w * 0.88, w * 0.72, Math.PI * 0.62, Math.PI * 1.38),
  },
  ')': {
    adv: 31,
    draw: (p, w) => addEllipticalArcStroke(p, 2, 47, 21, 43, w * 0.88, w * 0.72, -Math.PI * 0.38, Math.PI * 0.38),
  },
  '[': {
    adv: 29,
    draw: (p, w) => {
      p.rect(8, CAP_T - 2, w * 0.82, BASE - CAP_T + 14);
      p.rect(8, CAP_T - 2, 15, w * 0.72);
      p.rect(8, BASE + 12 - w * 0.72, 15, w * 0.72);
    },
  },
  ']': {
    adv: 29,
    draw: (p, w) => {
      p.rect(21 - w * 0.82, CAP_T - 2, w * 0.82, BASE - CAP_T + 14);
      p.rect(6, CAP_T - 2, 15, w * 0.72);
      p.rect(6, BASE + 12 - w * 0.72, 15, w * 0.72);
    },
  },
  '\'': { adv: 19, draw: (p, w) => p.rect(9.5 - w * 0.4, CAP_T, w * 0.8, 19) },
  '"': {
    adv: 33,
    draw: (p, w) => {
      p.rect(9 - w * 0.38, CAP_T, w * 0.76, 18);
      p.rect(23 - w * 0.38, CAP_T, w * 0.76, 18);
    },
  },
  '\u00b7': { adv: 25, draw: (p, w) => p.circle(12.5, 47, Math.min(w * 0.62, 6)) },
  '\u2248': {
    adv: 52,
    draw: (p, w) => {
      const h = w * 0.72;
      addBezierRibbon(p, 7, 39, 17, 29, 34, 48, 45, 36, h);
      addBezierRibbon(p, 7, 57, 17, 47, 34, 66, 45, 54, h);
    },
  },
  '~': { adv: 50, draw: (p, w) => addBezierRibbon(p, 6, 48, 16, 38, 33, 57, 44, 45, w * 0.72) },
  '%': {
    adv: 76,
    draw: (p, w) => {
      const sw = w * 0.6;
      addEllipticalArcStroke(p, 19, 25, 13.5, 15, sw, sw, 0, Math.PI * 2);
      addEllipticalArcStroke(p, 57, 62, 13.5, 15, sw, sw, 0, Math.PI * 2);
      addThickSegment(p, 17, BASE, 59, CAP_T, w * 0.76);
    },
  },
  '$': {
    adv: 54,
    draw: (p, w) => {
      const h = w * 0.8;
      addBezierRibbon(p, 42, 24, 38, 13, 13, 13, 13, 27, h);
      addBezierRibbon(p, 13, 27, 13, 44, 43, 41, 43, 59, h);
      addBezierRibbon(p, 43, 59, 43, 75, 11, 75, 10, 61, h);
      p.rect(27.5 - w * 0.34, CAP_T - 5, w * 0.68, BASE - CAP_T + 11);
    },
  },
  '\u00a3': {
    adv: 56,
    draw: (p, w) => {
      const h = w * 0.82;
      addEllipticalArcStroke(p, 33, 24, 15, 16, w * 0.86, h, Math.PI * 0.85, Math.PI * 2.02);
      p.rect(18, 22, w * 0.88, BASE - 22);
      addCrossbar(p, 10, 48, BASE - h, h);
      addCrossbar(p, 10, 39, 46, h * 0.86);
    },
  },
  '\u20ac': {
    adv: 58,
    draw: (p, w) => {
      const h = w * 0.8;
      addEllipticalArcStroke(p, 35, 43, 24, 34, w * 0.92, h, Math.PI * 0.22, Math.PI * 1.78);
      addCrossbar(p, 5, 41, 35, h * 0.8);
      addCrossbar(p, 5, 37, 49, h * 0.8);
    },
  },
  '&': {
    adv: 59,
    draw: (p, w) => {
      addEllipticalArcStroke(p, 26, 25, 13, 13, w * 0.78, w * 0.74, 0, Math.PI * 2);
      addBezierRibbon(p, 22, 37, 6, 46, 7, 74, 28, 74, w * 0.82);
      addBezierRibbon(p, 28, 74, 42, 74, 49, 59, 53, 48, w * 0.8);
      addThickSegment(p, 18, 36, 53, BASE, w * 0.82);
    },
  },
  '>': {
    adv: 48,
    draw: (p, w) => {
      addThickSegment(p, 10, 26, 38, 46, w * 0.82);
      addThickSegment(p, 38, 46, 10, 66, w * 0.82);
    },
  },
  '<': {
    adv: 48,
    draw: (p, w) => {
      addThickSegment(p, 38, 26, 10, 46, w * 0.82);
      addThickSegment(p, 10, 46, 38, 66, w * 0.82);
    },
  },
  '=': {
    adv: 50,
    draw: (p, w) => {
      addCrossbar(p, 7, 43, 38, w * 0.78);
      addCrossbar(p, 7, 43, 54, w * 0.78);
    },
  },

  // Digits (sleek open geometry)
  '0': {
    adv: 55,
    draw: (p, w) => addEllipticalArcStroke(p, 27.5, 43, 21, 35, w * 0.94, w * 0.84, 0, Math.PI * 2),
  },
  '1': {
    adv: 44,
    draw: (p, w, _b, s) => {
      addSerifV(p, 25 - w * 0.5, CAP_T, BASE, w, s, 0, 4);
      addThickSegment(p, 12, 21, 25, CAP_T + 3.5, w * 0.82);
      if (!s) addCrossbar(p, 12, 36, BASE - w * 0.76, w * 0.76);
    },
  },
  '2': {
    adv: 53,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.72 : 0.82);
      addBezierRibbon(p, 10, 26, 11, 10, 43, 10, 43, 27, w * 0.88);
      addBezierRibbon(p, 43, 26, 43, 43, 20, 55, 10, BASE - h * 0.45, w * 0.9);
      addCrossbar(p, 7, 46, BASE - h, h);
    },
  },
  '3': {
    adv: 53,
    draw: (p, w) => {
      const h = w * 0.82;
      addBezierRibbon(p, 11, 21, 15, 10, 43, 10, 42, 25, w * 0.86);
      addBezierRibbon(p, 42, 25, 42, 39, 27, 42, 22, 42, w * 0.84);
      addBezierRibbon(p, 22, 42, 34, 42, 45, 48, 44, 61, w * 0.88);
      addBezierRibbon(p, 44, 61, 44, 76, 13, 77, 10, 64, h);
    },
  },
  '4': {
    adv: 56,
    draw: (p, w) => {
      const h = w * 0.82;
      p.rect(35, CAP_T, w * 0.95, BASE - CAP_T);
      addThickSegment(p, 37, CAP_T + 2, 7, 56, w * 0.88);
      addCrossbar(p, 6, 49, 54, h);
    },
  },
  '5': {
    adv: 53,
    draw: (p, w) => {
      const h = w * 0.82;
      addCrossbar(p, 10, 44, CAP_T, h);
      p.rect(10, CAP_T, w * 0.88, 29);
      addEllipticalArcStroke(p, 26.5, 56, 20, 22, w * 0.92, h, -Math.PI * 0.68, Math.PI * 0.92);
    },
  },
  '6': {
    adv: 54,
    draw: (p, w) => {
      const h = w * 0.82;
      addEllipticalArcStroke(p, 27.5, 56, 19.5, 22, w * 0.92, h, 0, Math.PI * 2);
      addEllipticalArcStroke(p, 30.5, 43, 22.5, 35, w * 0.92, h, Math.PI * 0.95, Math.PI * 1.72);
    },
  },
  '7': {
    adv: 51,
    draw: (p, w) => {
      addCrossbar(p, 6, 45, CAP_T, w * 0.82);
      addThickSegment(p, 42, CAP_T + w * 0.48, 17, BASE, w * 0.9);
    },
  },
  '8': {
    adv: 54,
    draw: (p, w) => {
      const h = w * 0.8;
      addEllipticalArcStroke(p, 27, 25, 17, 17, w * 0.88, h, 0, Math.PI * 2);
      addEllipticalArcStroke(p, 27, 58, 20, 20, w * 0.92, h, 0, Math.PI * 2);
    },
  },
  '9': {
    adv: 54,
    draw: (p, w) => {
      const h = w * 0.82;
      addEllipticalArcStroke(p, 26.5, 30, 19.5, 22, w * 0.92, h, 0, Math.PI * 2);
      addEllipticalArcStroke(p, 23.5, 43, 22.5, 35, w * 0.92, h, -Math.PI * 0.05, Math.PI * 0.72);
    },
  },

  // Uppercase
  A: {
    adv: 64,
    draw: (p, w, _b, s) => {
      addThickSegment(p, 32, CAP_T + 2, 7, BASE, w * 0.96);
      addThickSegment(p, 32, CAP_T + 2, 57, BASE, w * (s ? 1.02 : 0.96));
      addCrossbar(p, 16, 48, 53, w * (s ? 0.65 : 0.82));
      if (s) {
        addCrossbar(p, 2, 16, BASE - 3.2, 3.2);
        addCrossbar(p, 48, 62, BASE - 3.2, 3.2);
      }
    },
  },
  B: {
    adv: 60,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.66 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 32, CAP_T, h);
      addCrossbar(p, 9, 31, 40, h);
      addCrossbar(p, 9, 33, BASE - h, h);
      addEllipticalArcStroke(p, 30, 26, 20, 18, w * 0.92, h, -Math.PI * 0.5, Math.PI * 0.5);
      addEllipticalArcStroke(p, 31, 59, 22, 19, w * 0.94, h, -Math.PI * 0.5, Math.PI * 0.5);
    },
  },
  C: {
    adv: 62,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.68 : 0.84);
      addEllipticalArcStroke(p, 35, 43, 27, 35, w * 0.96, h, Math.PI * 0.22, Math.PI * 1.78);
    },
  },
  D: {
    adv: 64,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.68 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 30, CAP_T, h);
      addCrossbar(p, 9, 30, BASE - h, h);
      addEllipticalArcStroke(p, 29, 43, 28, 35, w * 0.96, h, -Math.PI * 0.5, Math.PI * 0.5);
    },
  },
  E: {
    adv: 54,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.65 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 47, CAP_T, h);
      addCrossbar(p, 9, 43, 40, h);
      addCrossbar(p, 9, 48, BASE - h, h);
    },
  },
  F: {
    adv: 50,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.65 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 45, CAP_T, h);
      addCrossbar(p, 9, 40, 40, h);
    },
  },
  G: {
    adv: 65,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.68 : 0.84);
      addEllipticalArcStroke(p, 35, 43, 27, 35, w * 0.96, h, Math.PI * 0.02, Math.PI * 1.78);
      addCrossbar(p, 35, 58, 43, h);
      p.rect(58 - w * 0.92, 43, w * 0.92, 34);
    },
  },
  H: {
    adv: 64,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addSerifV(p, 55 - w, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 55, 40, w * (s ? 0.65 : 0.84));
    },
  },
  I: {
    adv: 28,
    draw: (p, w, _b, s) => addSerifV(p, 14 - w * 0.5, CAP_T, BASE, w, s, s ? 5 : 0, s ? 5 : 0),
  },
  J: {
    adv: 46,
    draw: (p, w, _b, s) => {
      addSerifV(p, 36 - w, CAP_T, 57, w, s, 4, 0);
      addEllipticalArcStroke(p, 21, 56, 15, 22, w * 0.92, w * 0.82, 0, Math.PI * 0.92);
    },
  },
  K: {
    adv: 60,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addThickSegment(p, 16, 48, 52, CAP_T + 1, w * 0.9);
      addThickSegment(p, 26, 38, 54, BASE, w * 0.94);
    },
  },
  L: {
    adv: 51,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 46, BASE - w * (s ? 0.68 : 0.84), w * (s ? 0.68 : 0.84));
    },
  },
  M: {
    adv: 76,
    draw: (p, w, _b, s) => {
      addSerifV(p, 8, CAP_T, BASE, w * 0.92, s);
      addSerifV(p, 68 - w * 0.92, CAP_T, BASE, w * 0.92, s);
      addThickSegment(p, 12, CAP_T + 3, 38, 62, w * 0.86);
      addThickSegment(p, 64, CAP_T + 3, 38, 62, w * 0.86);
    },
  },
  N: {
    adv: 64,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T, BASE, w * 0.92, s);
      addSerifV(p, 55 - w * 0.92, CAP_T, BASE, w * 0.92, s);
      addThickSegment(p, 13, CAP_T + 3, 51, BASE - 3, w * 0.88);
    },
  },
  O: {
    adv: 68,
    draw: (p, w, _b, s) => addEllipticalArcStroke(p, 34, 43, 27, 35, w * 0.98, w * (s ? 0.68 : 0.84), 0, Math.PI * 2),
  },
  P: {
    adv: 57,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.66 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 31, CAP_T, h);
      addCrossbar(p, 9, 31, 47 - h, h);
      addEllipticalArcStroke(p, 29, 27.5, 21, 19.5, w * 0.94, h, -Math.PI * 0.5, Math.PI * 0.5);
    },
  },
  Q: {
    adv: 68,
    draw: (p, w, _b, s) => {
      addEllipticalArcStroke(p, 34, 43, 27, 35, w * 0.98, w * (s ? 0.68 : 0.84), 0, Math.PI * 2);
      addThickSegment(p, 38, 58, 62, BASE + 7, w * 0.86);
    },
  },
  R: {
    adv: 60,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.66 : 0.84);
      addSerifV(p, 9, CAP_T, BASE, w, s);
      addCrossbar(p, 9, 31, CAP_T, h);
      addCrossbar(p, 9, 31, 46 - h, h);
      addEllipticalArcStroke(p, 30, 27, 21, 19, w * 0.94, h, -Math.PI * 0.5, Math.PI * 0.5);
      addThickSegment(p, 33, 44, 54, BASE, w * 0.94);
    },
  },
  S: {
    adv: 56,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.72 : 0.84);
      addBezierRibbon(p, 45, 22, 42, 10, 14, 10, 14, 24, h);
      addBezierRibbon(p, 14, 23, 14, 42, 46, 39, 46, 59, h);
      addBezierRibbon(p, 46, 58, 46, 76, 12, 77, 10, 62, h);
    },
  },
  T: {
    adv: 56,
    draw: (p, w, _b, s) => {
      addSerifV(p, 28 - w * 0.5, CAP_T, BASE, w, s, 0, 5);
      addCrossbar(p, 5, 51, CAP_T, w * (s ? 0.68 : 0.84));
    },
  },
  U: {
    adv: 64,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T, 54, w, s, 3, 0);
      addSerifV(p, 55 - w, CAP_T, 54, w, s, 3, 0);
      addEllipticalArcStroke(p, 32, 52, 23, 26, w * 0.96, w * (s ? 0.68 : 0.84), 0, Math.PI);
    },
  },
  V: {
    adv: 60,
    draw: (p, w) => {
      addThickSegment(p, 9, CAP_T, 30, BASE - 1, w * 0.92);
      addThickSegment(p, 51, CAP_T, 30, BASE - 1, w * 0.92);
    },
  },
  W: {
    adv: 84,
    draw: (p, w) => {
      addThickSegment(p, 8, CAP_T, 24, BASE - 1, w * 0.88);
      addThickSegment(p, 42, 22, 24, BASE - 1, w * 0.84);
      addThickSegment(p, 42, 22, 60, BASE - 1, w * 0.84);
      addThickSegment(p, 76, CAP_T, 60, BASE - 1, w * 0.88);
    },
  },
  X: {
    adv: 58,
    draw: (p, w) => {
      addThickSegment(p, 9, CAP_T + 1, 49, BASE - 1, w * 0.92);
      addThickSegment(p, 49, CAP_T + 1, 9, BASE - 1, w * 0.92);
    },
  },
  Y: {
    adv: 56,
    draw: (p, w, _b, s) => {
      addThickSegment(p, 8, CAP_T + 1, 28, 45, w * 0.9);
      addThickSegment(p, 48, CAP_T + 1, 28, 45, w * 0.9);
      addSerifV(p, 28 - w * 0.5, 43, BASE, w, s, 0, 5);
    },
  },
  Z: {
    adv: 56,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.68 : 0.84);
      addCrossbar(p, 7, 49, CAP_T, h);
      addThickSegment(p, 47, CAP_T + h * 0.5, 9, BASE - h * 0.5, w * 0.92);
      addCrossbar(p, 7, 50, BASE - h, h);
    },
  },

  // Lowercase
  a: {
    adv: 51,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.64 : 0.72);
      addBezierRibbon(p, 12, 39, 16, 30, 39, 30, 39, 44, h);
      p.rect(42 - w * 0.9, 42, w * 0.9, BASE - 42);
      addEllipticalArcStroke(p, 24, 63, 18, 15, w * 0.84, h, 0, Math.PI * 2);
      if (s) addCrossbar(p, 36, 47, BASE - 3.2, 3.2);
    },
  },
  b: {
    adv: 54,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T - 2, BASE, w * 0.92, s, 3, 0);
      addEllipticalArcStroke(p, 28, 53.5, 20, 24.5, w * 0.9, w * (s ? 0.68 : 0.82), 0, Math.PI * 2);
    },
  },
  c: {
    adv: 48,
    draw: (p, w, _b, s) =>
      addEllipticalArcStroke(p, 26, 53.5, 19.5, 24.5, w * 0.92, w * (s ? 0.68 : 0.82), Math.PI * 0.2, Math.PI * 1.8),
  },
  d: {
    adv: 54,
    draw: (p, w, _b, s) => {
      addSerifV(p, 45 - w * 0.92, CAP_T - 2, BASE, w * 0.92, s, 3, 2);
      addEllipticalArcStroke(p, 26, 53.5, 20, 24.5, w * 0.9, w * (s ? 0.68 : 0.82), 0, Math.PI * 2);
    },
  },
  e: {
    adv: 51,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.62 : 0.72);
      addEllipticalArcStroke(p, 26, 53.5, 20, 25, w * 0.84, h, Math.PI * 0.24, Math.PI * 1.98);
      addCrossbar(p, 8, 44, 47, h * 0.84);
    },
  },
  f: {
    adv: 33,
    draw: (p, w, _b, s) => {
      p.rect(13, 18, w * 0.9, BASE - 18);
      addEllipticalArcStroke(p, 23, 19, 10, 13, w * 0.86, w * 0.78, Math.PI, Math.PI * 1.85);
      addCrossbar(p, 4, 29, X_T + 1, w * 0.78);
      if (s) addCrossbar(p, 8, 25, BASE - 3, 3);
    },
  },
  g: {
    adv: 54,
    draw: (p, w) => {
      const h = w * 0.8;
      addEllipticalArcStroke(p, 26, 52, 19, 23, w * 0.88, h, 0, Math.PI * 2);
      p.rect(45 - w * 0.92, X_T, w * 0.92, 48);
      addEllipticalArcStroke(p, 26, 77, 19, 17, w * 0.88, h, Math.PI * 0.05, Math.PI * 0.95);
    },
  },
  h: {
    adv: 53,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T - 2, BASE, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 27, 48, 18, 19, w * 0.88, w * 0.8, Math.PI, Math.PI * 2);
      addSerifV(p, 45 - w * 0.92, 47, BASE, w * 0.92, s, 0, 3);
    },
  },
  i: {
    adv: 25,
    draw: (p, w, _b, s) => {
      p.circle(12.5, 13, Math.min(w * 0.58, 5.8));
      addSerifV(p, 12.5 - w * 0.45, X_T, BASE, w * 0.9, s, 3, 3);
    },
  },
  j: {
    adv: 26,
    draw: (p, w) => {
      p.circle(15, 13, Math.min(w * 0.58, 5.8));
      p.rect(15 - w * 0.45, X_T, w * 0.9, 51);
      addEllipticalArcStroke(p, 7, 79, 8.5, 15, w * 0.86, w * 0.78, 0, Math.PI * 0.85);
    },
  },
  k: {
    adv: 48,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, CAP_T - 2, BASE, w * 0.92, s, 3, 3);
      addThickSegment(p, 15, 58, 42, X_T, w * 0.84);
      addThickSegment(p, 24, 48, 44, BASE, w * 0.9);
    },
  },
  l: {
    adv: 25,
    draw: (p, w, _b, s) => addSerifV(p, 12.5 - w * 0.45, CAP_T - 2, BASE, w * 0.9, s, 3, 3),
  },
  m: {
    adv: 79,
    draw: (p, w, _b, s) => {
      const sw = w * 0.88;
      addSerifV(p, 8, X_T, BASE, sw, s, 3, 3);
      addEllipticalArcStroke(p, 23.5, 48, 15.5, 19, sw, w * 0.78, Math.PI, Math.PI * 2);
      addSerifV(p, 39.5 - sw * 0.5, 47, BASE, sw, s, 0, 3);
      addEllipticalArcStroke(p, 55.5, 48, 15.5, 19, sw, w * 0.78, Math.PI, Math.PI * 2);
      addSerifV(p, 71 - sw, 47, BASE, sw, s, 0, 3);
    },
  },
  n: {
    adv: 53,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, X_T, BASE, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 27, 48, 18, 19, w * 0.88, w * 0.8, Math.PI, Math.PI * 2);
      addSerifV(p, 45 - w * 0.92, 47, BASE, w * 0.92, s, 0, 3);
    },
  },
  o: {
    adv: 54,
    draw: (p, w, _b, s) => addEllipticalArcStroke(p, 27, 53.5, 20.5, 24.5, w * 0.9, w * (s ? 0.68 : 0.82), 0, Math.PI * 2),
  },
  p: {
    adv: 54,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, X_T, DESC, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 28, 53.5, 20, 24.5, w * 0.9, w * (s ? 0.68 : 0.82), 0, Math.PI * 2);
    },
  },
  q: {
    adv: 54,
    draw: (p, w, _b, s) => {
      addSerifV(p, 45 - w * 0.92, X_T, DESC, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 26, 53.5, 20, 24.5, w * 0.9, w * (s ? 0.68 : 0.82), 0, Math.PI * 2);
    },
  },
  r: {
    adv: 36,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, X_T, BASE, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 24, 43, 14, 14, w * 0.86, w * 0.8, Math.PI, Math.PI * 1.78);
    },
  },
  s: {
    adv: 46,
    draw: (p, w, _b, s) => {
      const h = w * (s ? 0.7 : 0.8);
      addBezierRibbon(p, 37, 40, 35, 32, 12, 32, 12, 42, h);
      addBezierRibbon(p, 12, 41, 12, 54, 38, 51, 38, 64, h);
      addBezierRibbon(p, 38, 63, 38, 76, 11, 76, 9, 65, h);
    },
  },
  t: {
    adv: 33,
    draw: (p, w) => {
      p.rect(13.5, 14, w * 0.9, 49);
      addCrossbar(p, 4, 28, X_T, w * 0.76);
      addEllipticalArcStroke(p, 23.5, 62, 10, 15, w * 0.88, w * 0.78, Math.PI * 0.12, Math.PI);
    },
  },
  u: {
    adv: 53,
    draw: (p, w, _b, s) => {
      addSerifV(p, 9, X_T, 61, w * 0.92, s, 3, 0);
      addSerifV(p, 45 - w * 0.92, X_T, BASE, w * 0.92, s, 3, 3);
      addEllipticalArcStroke(p, 27, 60, 18, 18, w * 0.88, w * 0.8, 0, Math.PI);
    },
  },
  v: {
    adv: 48,
    draw: (p, w) => {
      addThickSegment(p, 7, X_T, 24, BASE - 1, w * 0.86);
      addThickSegment(p, 41, X_T, 24, BASE - 1, w * 0.86);
    },
  },
  w: {
    adv: 70,
    draw: (p, w) => {
      addThickSegment(p, 7, X_T, 19, BASE - 1, w * 0.82);
      addThickSegment(p, 35, 36, 19, BASE - 1, w * 0.8);
      addThickSegment(p, 35, 36, 51, BASE - 1, w * 0.8);
      addThickSegment(p, 63, X_T, 51, BASE - 1, w * 0.82);
    },
  },
  x: {
    adv: 48,
    draw: (p, w) => {
      addThickSegment(p, 8, X_T, 40, BASE, w * 0.86);
      addThickSegment(p, 40, X_T, 8, BASE, w * 0.86);
    },
  },
  y: {
    adv: 49,
    draw: (p, w) => {
      addThickSegment(p, 7, X_T, 25, 76, w * 0.84);
      addThickSegment(p, 42, X_T, 18, DESC, w * 0.86);
    },
  },
  z: {
    adv: 46,
    draw: (p, w) => {
      const h = w * 0.8;
      addCrossbar(p, 6, 40, X_T, h);
      addThickSegment(p, 38, X_T + h * 0.5, 8, BASE - h * 0.5, w * 0.84);
      addCrossbar(p, 6, 41, BASE - h, h);
    },
  },
  // Spanish & European Accented Characters
  '\u00f3': {
    adv: 54,
    draw: (p, w, b, s) => {
      GLYPHS['o']!.draw(p, w, b, s);
      addThickSegment(p, 24, 21, 34, 11, w * 0.65);
    },
  },
  '\u00e1': {
    adv: 51,
    draw: (p, w, b, s) => {
      GLYPHS['a']!.draw(p, w, b, s);
      addThickSegment(p, 23, 21, 33, 11, w * 0.65);
    },
  },
  '\u00e9': {
    adv: 51,
    draw: (p, w, b, s) => {
      GLYPHS['e']!.draw(p, w, b, s);
      addThickSegment(p, 23, 21, 33, 11, w * 0.65);
    },
  },
  '\u00ed': {
    adv: 25,
    draw: (p, w, _b, s) => {
      addSerifV(p, 12.5 - w * 0.45, X_T, BASE, w * 0.9, s, 3, 3);
      addThickSegment(p, 10, 21, 19, 11, w * 0.65);
    },
  },
  '\u00fa': {
    adv: 53,
    draw: (p, w, b, s) => {
      GLYPHS['u']!.draw(p, w, b, s);
      addThickSegment(p, 24, 21, 34, 11, w * 0.65);
    },
  },
  '\u00f1': {
    adv: 53,
    draw: (p, w, b, s) => {
      GLYPHS['n']!.draw(p, w, b, s);
      addBezierRibbon(p, 12, 18, 22, 10, 32, 23, 42, 15, w * 0.62);
    },
  },
};

const KERNING: Record<string, number> = {
  Av: -6, Aw: -5, Ay: -5, AV: -4,
  Ta: -5, Te: -5, To: -5, Tr: -4, Tu: -3, Ty: -4, TO: -3,
  Va: -6, Ve: -5, Vo: -5, VA: -4,
  Wa: -4, We: -4, Wo: -4, WE: -2,
  Ya: -6, Ye: -5, Yo: -5,
  LT: -5, LV: -5, LW: -4, LY: -6,
  PA: -4, FA: -4, ro: -2, ra: -2, te: -2, to: -2, vo: -2, we: -2, wo: -2,
  '1.': -2, '.1': -2, ', ': -2, ' 1': -2, '3-': -1, '-2': -1, '1-': -2, '-0': -1,
};

interface CachedGlyph {
  readonly width: number;
  readonly height: number;
  readonly xOff: number;
  readonly yOff: number;
  readonly alpha: Float32Array;
  readonly advance: number;
}

class FontRenderer {
  private cache = new Map<string, CachedGlyph>();

  private getGlyph(
    ch: string,
    size: number,
    bold: boolean,
    italic: boolean,
    serif: boolean,
    cond: number,
    sub: number,
  ): CachedGlyph {
    const def = GLYPHS[ch] ?? GLYPHS[' ']!;
    const key = `${ch}|${size.toFixed(2)}|${bold ? 1 : 0}|${italic ? 1 : 0}|${serif ? 1 : 0}|${cond.toFixed(2)}|${sub}`;
    const existing = this.cache.get(key);
    if (existing) return existing;

    const scaleY = size / 100;
    const scaleX = scaleY * cond;
    const strokeW = bold
      ? serif
        ? 12.6
        : size >= 15
          ? 12.4
          : 11.6
      : serif
        ? 9.0
        : size <= 10.5
          ? 8.5
          : 8.1;
    const adv = def.adv * scaleX;
    if (ch === ' ') {
      const g: CachedGlyph = { width: 0, height: 0, xOff: 0, yOff: 0, alpha: new Float32Array(0), advance: adv };
      this.cache.set(key, g);
      return g;
    }

    const pb = new PathBuilder();
    def.draw(pb, strokeW, bold, serif);
    const skew = italic ? -0.18 * scaleX : 0;
    const subpaths = flattenSubpaths(pb.cmds, scaleX, scaleY, sub * 0.25, 0, skew);

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const poly of subpaths) {
      for (const pt of poly) {
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1];
        if (pt[1] > maxY) maxY = pt[1];
      }
    }

    if (!Number.isFinite(minX)) {
      const g: CachedGlyph = { width: 0, height: 0, xOff: 0, yOff: 0, alpha: new Float32Array(0), advance: adv };
      this.cache.set(key, g);
      return g;
    }

    const xOff = Math.floor(minX) - 1;
    const yOff = Math.floor(minY) - 1;
    const gw = Math.max(1, Math.ceil(maxX) - xOff + 1);
    const gh = Math.max(1, Math.ceil(maxY) - yOff + 1);
    const alpha = new Float32Array(gw * gh);
    const ssaa = size <= 16 ? 6 : 4;
    const xs: number[] = [];
    const rowCov = new Float32Array(gw);

    for (const poly of subpaths) {
      if (poly.length < 3) continue;
      const edges: PolyEdge[] = [];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        if (Math.abs(a[1] - b[1]) < 1e-6) continue;
        if (a[1] < b[1]) edges.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], dir: 1 });
        else edges.push({ x0: b[0], y0: b[1], x1: a[0], y1: a[1], dir: -1 });
      }
      if (edges.length === 0) continue;

      for (let py = 0; py < gh; py++) {
        rowCov.fill(0);
        const worldYBase = yOff + py;
        for (let sy = 0; sy < ssaa; sy++) {
          const scanY = worldYBase + (sy + 0.5) / ssaa;
          xs.length = 0;
          for (let i = 0; i < edges.length; i++) {
            const e = edges[i]!;
            if (scanY >= e.y0 && scanY < e.y1) {
              xs.push(e.x0 + ((scanY - e.y0) / (e.y1 - e.y0)) * (e.x1 - e.x0));
            }
          }
          if (xs.length < 2) continue;
          xs.sort((a, b) => a - b);
          for (let i = 0; i + 1 < xs.length; i += 2) {
            const startX = xs[i]!;
            const endX = xs[i + 1]!;
            const cs = Math.max(0, Math.floor(startX - xOff));
            const ce = Math.min(gw - 1, Math.floor(endX - xOff));
            for (let px = cs; px <= ce; px++) {
              const s = Math.max(startX, xOff + px);
              const e = Math.min(endX, xOff + px + 1);
              if (e > s) rowCov[px] += (e - s) / ssaa;
            }
          }
        }
        const gOff = py * gw;
        for (let px = 0; px < gw; px++) {
          const v = rowCov[px]!;
          if (v > alpha[gOff + px]!) alpha[gOff + px] = v;
        }
      }
    }

    // Gentle contrast curve only on ultra-small digest sizes so larger headlines stay silky-smooth
    for (let i = 0; i < alpha.length; i++) {
      const v = Math.min(1, alpha[i]!);
      alpha[i] = size <= 11 ? Math.pow(v, 0.9) : v;
    }

    const g: CachedGlyph = { width: gw, height: gh, xOff, yOff, alpha, advance: adv };
    this.cache.set(key, g);
    return g;
  }

  measure(text: string, size: number, bold = false, italic = false, serif = false, cond = 1): number {
    let w = 0;
    const scaleX = (size / 100) * cond;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      const def = GLYPHS[ch] ?? GLYPHS[' ']!;
      w += def.adv * scaleX;
      if (i + 1 < text.length) w += (KERNING[ch + text[i + 1]!] ?? 0) * scaleX;
    }
    void bold;
    void italic;
    void serif;
    return w;
  }

  drawText(
    canvas: Canvas2D,
    text: string,
    x: number,
    yTop: number,
    size: number,
    color: RGBA,
    opts?: { bold?: boolean; italic?: boolean; serif?: boolean; cond?: number; align?: 'left' | 'center' | 'right' },
  ): number {
    const bold = opts?.bold ?? false;
    const italic = opts?.italic ?? false;
    const serif = opts?.serif ?? false;
    const cond = opts?.cond ?? 1;
    const align = opts?.align ?? 'left';

    const totalW = this.measure(text, size, bold, italic, serif, cond);
    let penX = align === 'center' ? x - totalW * 0.5 : align === 'right' ? x - totalW : x;
    const baseAlpha = color[3] / 255;
    const scaleX = (size / 100) * cond;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      const shifted = penX + 0.125;
      const baseX = Math.floor(shifted);
      const sub = Math.max(0, Math.min(3, Math.floor((shifted - baseX) * 4)));
      const g = this.getGlyph(ch, size, bold, italic, serif, cond, sub);
      if (g.width > 0) {
        const gx = baseX + g.xOff;
        const gy = Math.round(yTop) + g.yOff;
        for (let py = 0; py < g.height; py++) {
          const dy = gy + py;
          if (dy < 0 || dy >= canvas.height) continue;
          const rowOff = dy * canvas.width;
          const gRow = py * g.width;
          for (let px = 0; px < g.width; px++) {
            const dx = gx + px;
            if (dx < 0 || dx >= canvas.width) continue;
            const a = g.alpha[gRow + px]! * baseAlpha;
            if (a > 0.004) canvas.blendPixel((rowOff + dx) * 4, color[0], color[1], color[2], a);
          }
        }
      }
      penX += g.advance;
      if (i + 1 < text.length) penX += (KERNING[ch + text[i + 1]!] ?? 0) * scaleX;
    }
    return totalW;
  }

  wrapText(text: string, maxWidth: number, size: number, bold = false, italic = false, serif = false, cond = 1): string[] {
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let cur = '';
    for (const word of words) {
      const cand = cur ? `${cur} ${word}` : word;
      if (this.measure(cand, size, bold, italic, serif, cond) <= maxWidth || !cur) cur = cand;
      else {
        lines.push(cur);
        cur = word;
      }
    }
    if (cur) lines.push(cur);
    return lines;
  }
}

// ---------- PNG Encoder ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function encodePNG(canvas: Canvas2D): Uint8Array {
  const w = canvas.width;
  const h = canvas.height;
  const rowBytes = w * 3;
  const raw = new Uint8Array(h * (1 + rowBytes));
  const rgba = canvas.buf;
  const prevRow = new Uint8Array(rowBytes);
  const curRow = new Uint8Array(rowBytes);
  const cands = [new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes), new Uint8Array(rowBytes)];

  for (let y = 0; y < h; y++) {
    const srcOff = y * w * 4;
    for (let x = 0; x < w; x++) {
      const si = srcOff + x * 4;
      const di = x * 3;
      curRow[di] = rgba[si]!;
      curRow[di + 1] = rgba[si + 1]!;
      curRow[di + 2] = rgba[si + 2]!;
    }
    let bestFilter = 0;
    let bestScore = Infinity;
    for (let f = 0; f <= 4; f++) {
      const dst = cands[f]!;
      let score = 0;
      for (let i = 0; i < rowBytes; i++) {
        const cur = curRow[i]!;
        const left = i >= 3 ? curRow[i - 3]! : 0;
        const up = prevRow[i]!;
        const upLeft = i >= 3 ? prevRow[i - 3]! : 0;
        let v = cur;
        if (f === 1) v = (cur - left) & 0xff;
        else if (f === 2) v = (cur - up) & 0xff;
        else if (f === 3) v = (cur - ((left + up) >> 1)) & 0xff;
        else if (f === 4) v = (cur - paeth(left, up, upLeft)) & 0xff;
        dst[i] = v;
        score += v > 127 ? 256 - v : v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
      }
    }
    const rowOff = y * (1 + rowBytes);
    raw[rowOff] = bestFilter;
    raw.set(cands[bestFilter]!, rowOff + 1);
    prevRow.set(curRow);
  }

  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w, false);
  idv.setUint32(4, h, false);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const compressed = deflateSync(raw, { level: 9 });
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const cIHDR = pngChunk('IHDR', ihdr);
  const cIDAT = pngChunk('IDAT', compressed);
  const cIEND = pngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + cIHDR.length + cIDAT.length + cIEND.length);
  let pos = 0;
  for (const part of [sig, cIHDR, cIDAT, cIEND]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

// ---------- Palette & Data Structures ----------

type RegionId =
  | 'EUROPE'
  | 'MID. EAST'
  | 'N. AMERICA'
  | 'LATIN AM.'
  | 'E. ASIA'
  | 'AFRICA'
  | 'RUS/UKR'
  | 'S. ASIA'
  | 'SE ASIA'
  | 'OCEANIA'
  | 'SPACE'
  | 'GLOBAL';

const REGION_META: readonly { id: RegionId; color: RGBA }[] = [
  { id: 'EUROPE', color: hex('#1E549F') },
  { id: 'MID. EAST', color: hex('#C45116') },
  { id: 'N. AMERICA', color: hex('#9E1C20') },
  { id: 'LATIN AM.', color: hex('#7E22CE') },
  { id: 'E. ASIA', color: hex('#BE185D') },
  { id: 'AFRICA', color: hex('#9C7212') },
  { id: 'RUS/UKR', color: hex('#3B4B6B') },
  { id: 'S. ASIA', color: hex('#167A4B') },
  { id: 'SE ASIA', color: hex('#2846A6') },
  { id: 'OCEANIA', color: hex('#0F7692') },
  { id: 'SPACE', color: hex('#312E81') },
  { id: 'GLOBAL', color: hex('#374151') },
];

function regionColor(region: RegionId): RGBA {
  return REGION_META.find((r) => r.id === region)?.color ?? hex('#374151');
}

type SureLevel = 'OFFICIAL' | 'CONFIRMED' | 'REPORTED' | 'CLAIM';

function sureStyle(level: SureLevel): { fill: RGBA; border: RGBA; fg: RGBA } {
  if (level === 'OFFICIAL') return { fill: hex('#EFF6FF'), border: hex('#2563EB'), fg: hex('#1E40AF') };
  if (level === 'CONFIRMED') return { fill: hex('#ECFDF5'), border: hex('#15803D'), fg: hex('#14532D') };
  if (level === 'REPORTED') return { fill: hex('#FFFBEB'), border: hex('#B45309'), fg: hex('#92400E') };
  return { fill: hex('#FEF2F2'), border: hex('#B91C1C'), fg: hex('#991B1B') };
}

interface IllustratedStory {
  readonly num: number;
  readonly city: string;
  readonly region: RegionId;
  readonly topic: string;
  readonly headline: string;
  readonly line: string;
  readonly why?: string;
  readonly statBadge?: string;
  readonly badgeColor?: RGBA;
  readonly sure: SureLevel;
  readonly lon: number;
  readonly lat: number;
  readonly drawScene: (c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number) => void;
}

interface DigestStory {
  readonly num: number;
  readonly region: RegionId;
  readonly city: string;
  readonly text: string;
  readonly source: string;
  readonly sure: SureLevel;
}

// ---------- Bespoke Editorial Vector Scenes (13 Lush 72-92px Sunday 29 Nov Artworks) ----------

function drawSpainElectionScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#1B263B')], [0.68, hex('#2D415E')], [1, hex('#D9D3C7')]]));
  const horizon = y + h * 0.76;
  c.fillRect(x, horizon, w, y + h - horizon, solid(hex('#C4B89E')));

  // Congress Palace (Madrid) on Left
  const cx = x + 64;
  c.fillRect(cx - 48, horizon - 34, 96, 34, solid(hex('#E9DFC9')));
  c.fillPath(new PathBuilder().polygon([[cx - 42, horizon - 34], [cx, horizon - 52], [cx + 42, horizon - 34]]), solid(hex('#D5C7A8')));
  c.fillPath(new PathBuilder().polygon([[cx - 32, horizon - 36], [cx, horizon - 49], [cx + 32, horizon - 36]]), solid(hex('#B59A66')));
  for (let i = 0; i < 5; i++) c.fillRect(cx - 32 + i * 15, horizon - 32, 4.5, 30, solid(hex('#FAF5EB')));
  c.fillRect(cx - 14, horizon - 12, 28, 12, solid(hex('#7F1D1D')));
  c.line(cx, horizon - 52, cx, horizon - 70, 1.4, hex('#E2E8F0'));
  c.fillRect(cx + 1, horizon - 70, 18, 3.5, solid(hex('#AA151B')));
  c.fillRect(cx + 1, horizon - 66.5, 18, 5, solid(hex('#F1BF00')));
  c.fillRect(cx + 1, horizon - 61.5, 18, 3.5, solid(hex('#AA151B')));

  // Embedded RTVE / Sigma Dos 29-N Exit Poll Chart on Right (cleanly below badge)
  const px = x + 120;
  const pw = w - 126;
  c.fillRoundRect(px, y + 23, pw, h - 29, 4, solid(hex('#0F172A', 232)));
  c.strokeRoundRect(px, y + 23, pw, h - 29, 4, 0.9, hex('#F1BF00', 170));
  font.drawText(c, 'RTVE EXIT POLL', px + 6, y + 26.5, 7.2, hex('#FDE047'), { bold: true, cond: 0.94 });

  const bars: readonly [string, number, string, RGBA][] = [
    ['PP', 131.5 / 176, '129-134', hex('#3B82F6')],
    ['PSOE', 121.5 / 176, '119-124', hex('#EF4444')],
    ['VOX', 46 / 176, '44-48', hex('#22C55E')],
  ];
  const barMaxW = pw - 52;
  for (let i = 0; i < bars.length; i++) {
    const [lbl, frac, val, col] = bars[i]!;
    const ry = y + 38 + i * 14;
    font.drawText(c, lbl, px + 6, ry, 7.2, hex('#CBD5E1'), { bold: true, cond: 0.92 });
    c.fillRect(px + 30, ry + 1, barMaxW, 6.5, solid(hex('#334155')));
    c.fillRect(px + 30, ry + 1, Math.min(barMaxW, barMaxW * frac), 6.5, solid(col));
    font.drawText(c, val, px + pw - 5, ry, 7, hex('#F8FAFC'), { bold: true, align: 'right', cond: 0.9 });
  }
  font.drawText(c, 'RIGHT 175-184 (176 MAJ)', px + 6, y + h - 14.5, 7.4, hex('#93C5FD'), { bold: true, cond: 0.9 });
}

function drawSwissVoteScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#1A4B6E')], [0.68, hex('#4D82AA')], [1, hex('#DCE7EE')]]));
  const groundY = y + h * 0.78;
  c.fillRect(x, groundY, w, y + h - groundY, solid(hex('#CBD5E1')));
  // Alpine peaks
  c.fillPath(new PathBuilder().polygon([[x, groundY], [x + 34, y + 36], [x + 68, groundY - 6], [x + 112, y + 26], [x + 158, groundY]]), solid(hex('#8FAFC4')));
  c.fillPath(new PathBuilder().polygon([[x + 26, y + 48], [x + 34, y + 36], [x + 43, y + 48]]), solid(hex('#F8FAFC')));
  c.fillPath(new PathBuilder().polygon([[x + 100, y + 40], [x + 112, y + 26], [x + 125, y + 40]]), solid(hex('#F8FAFC')));

  // Bundeshaus Bern
  const bx = x + 76;
  c.fillRect(bx - 48, groundY - 26, 96, 26, solid(hex('#DBD3C4')));
  c.fillPath(new PathBuilder().arc(bx, groundY - 26, 19, 19, Math.PI, Math.PI * 2, true).close(), solid(hex('#4C8B74')));
  c.line(bx, groundY - 45, bx, groundY - 56, 1.5, hex('#FACC15'));
  for (let i = 0; i < 5; i++) c.fillRect(bx - 36 + i * 16, groundY - 19, 6, 9, solid(hex('#475569')));

  // Semicircular Vote Gauge Right
  const px = x + 136;
  const pw = w - 142;
  c.fillRoundRect(px, y + 23, pw, h - 29, 4, solid(hex('#0F172A', 228)));
  c.strokeRoundRect(px, y + 23, pw, h - 29, 4, 0.9, hex('#22C55E', 175));
  const gx = px + pw * 0.5;
  const gy = y + 66;
  const track = new PathBuilder();
  addEllipticalArcStroke(track, gx, gy, 30, 30, 8, 8, Math.PI, Math.PI * 2);
  c.fillPath(track, solid(hex('#334155')), 4);
  const yesArc = new PathBuilder();
  addEllipticalArcStroke(yesArc, gx, gy, 30, 30, 8, 8, Math.PI, Math.PI * (1 + 0.543));
  c.fillPath(yesArc, solid(hex('#22C55E')), 4);
  font.drawText(c, '54.3%', gx, gy - 14, 11.5, hex('#4ADE80'), { bold: true, align: 'center', cond: 0.94 });
  font.drawText(c, '36 ALLIES', gx, gy + 4, 7.2, hex('#CBD5E1'), { bold: true, align: 'center', cond: 0.94 });
}

function drawHormuzScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#1B1323')], [0.58, hex('#582224')], [1, hex('#0E2538')]]));
  // Sea waves
  c.fillRect(x, y + h * 0.62, w, h * 0.38, solid(hex('#0A1C2E')));
  c.fillRect(x, y + h * 0.72, w, 2, solid(hex('#1D4363')));
  c.fillRect(x + 24, y + h * 0.84, w - 48, 1.5, solid(hex('#1D4363')));

  // Khasab Musandam dark headland
  c.fillPath(new PathBuilder().polygon([[x, y + h * 0.62], [x + 44, y + h * 0.38], [x + 88, y + h * 0.62]]), solid(hex('#1E2028')));

  // Struck Supertanker
  const tx = x + 54;
  const ty = y + h * 0.65;
  c.fillPath(new PathBuilder().polygon([[tx, ty], [tx + 128, ty], [tx + 118, ty + 13], [tx + 10, ty + 13]]), solid(hex('#7F1D1D')));
  c.fillRect(tx + 14, ty - 7, 94, 7, solid(hex('#334155')));
  c.fillRect(tx + 88, ty - 19, 18, 12, solid(hex('#E2E8F0')));
  c.fillRect(tx + 92, ty - 16, 10, 3, solid(hex('#1E293B')));
  // Distant 2nd tanker silhouette
  c.fillRect(x + 170, ty - 12, 46, 5, solid(hex('#475569')));
  c.fillCircle(x + 190, ty - 18, 7, solid(hex('#EA580C', 210)));

  // Dramatic fire & rising black smoke plumes
  c.fillCircle(tx + 54, ty - 14, 11, solid(hex('#F97316', 240)));
  c.fillCircle(tx + 54, ty - 12, 6, solid(hex('#FDE047')));
  c.fillCircle(tx + 48, ty - 26, 13, solid(hex('#374151', 215)));
  c.fillCircle(tx + 60, ty - 35, 11, solid(hex('#1F2937', 195)));
  c.fillCircle(tx + 44, ty - 42, 8, solid(hex('#111827', 170)));

  // Foreground spiked sea mine
  const mx = x + w - 34;
  const my = y + h - 14;
  c.fillCircle(mx, my, 6.5, solid(hex('#111827')));
  c.line(mx - 9, my, mx + 9, my, 1.4, hex('#DC2626'));
  c.line(mx, my - 9, mx, my + 9, 1.4, hex('#DC2626'));
  c.fillCircle(mx, my, 2.5, solid(hex('#EF4444')));
}

function drawQatarF1Scene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#0B1020')], [0.55, hex('#23324D')], [1, hex('#1F242D')]]));
  // Floodlight towers & beam glow
  for (let i = 0; i < 4; i++) {
    const lx = x + 22 + i * 48;
    c.line(lx, y + 38, lx + 7, y + 14, 1.4, hex('#64748B'));
    c.fillRect(lx, y + 11, 14, 4.5, solid(hex('#FEF08A')));
  }
  // Sweeping Lusail track + red/white FIA kerbs
  c.fillPath(new PathBuilder().polygon([[x, y + h], [x, y + h * 0.56], [x + w, y + h * 0.48], [x + w, y + h]]), solid(hex('#262B34')));
  for (let k = 0; k < 10; k++) {
    c.fillRect(x + k * 20, y + h * 0.54 - k * 0.7, 11, 3.5, solid(k % 2 === 0 ? hex('#DC2626') : hex('#F8FAFC')));
  }
  // Checkered gantry pillar
  c.fillRect(x + w - 26, y + 18, 4, 24, solid(hex('#94A3B8')));
  // Mercedes #1 & #2 F1 cars in perspective
  const cars: readonly [number, number, RGBA][] = [
    [x + 124, y + h - 18, hex('#00D2BE')],
    [x + 56, y + h - 25, hex('#94A3B8')],
  ];
  for (const [cx, cy, stripe] of cars) {
    c.fillPath(new PathBuilder().polygon([[cx - 26, cy + 3], [cx + 26, cy + 3], [cx + 21, cy - 5], [cx - 7, cy - 7]]), solid(hex('#E2E8F0')));
    c.fillRect(cx - 8, cy - 3, 22, 2.5, solid(stripe));
    c.fillCircle(cx - 17, cy + 4, 4.8, solid(hex('#090D16')));
    c.fillCircle(cx + 17, cy + 4, 4.8, solid(hex('#090D16')));
  }
}

function drawSpaceXScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x + w, y + h, [[0, hex('#090E1C')], [0.65, hex('#173157')], [1, hex('#42567A')]]));
  for (const [sx, sy] of [[18, 22], [44, 14], [148, 20], [176, 36], [132, 12], [68, 34]]) {
    c.fillCircle(x + sx, y + sy, 1.1, solid(hex('#F1F5F9', 220)));
  }
  // Florida coast + launch tower
  c.fillRect(x, y + h - 12, w, 12, solid(hex('#1E293B')));
  c.fillRect(x + 36, y + 18, 12, h - 30, solid(hex('#475569')));
  c.line(x + 48, y + 26, x + 64, y + 26, 1.5, hex('#94A3B8'));
  // Exhaust cloud & flame
  c.fillCircle(x + 82, y + h - 11, 18, solid(hex('#CBD5E1', 150)));
  c.fillCircle(x + 92, y + h - 10, 14, solid(hex('#F97316', 210)));
  c.fillCircle(x + 90, y + h - 15, 8, solid(hex('#FEF08A', 240)));
  // Falcon 9 + Cygnus fairing
  c.fillRect(x + 86, y + 16, 8, 36, solid(hex('#F8FAFC')));
  c.fillPath(new PathBuilder().polygon([[x + 86, y + 16], [x + 90, y + 7], [x + 94, y + 16]]), solid(hex('#FFFFFF')));
  c.fillRect(x + 88, y + 40, 4, 8, solid(hex('#0F172A')));
  // Orbital arc & Cygnus module icon upper right
  c.line(x + 98, y + 44, x + w - 24, y + 26, 1.3, hex('#38BDF8', 190), [4, 3]);
  c.fillRoundRect(x + w - 28, y + 22, 12, 8, 2, solid(hex('#E2E8F0')));
  c.fillRect(x + w - 34, y + 24, 6, 4, solid(hex('#60A5FA')));
  c.fillRect(x + w - 16, y + 24, 6, 4, solid(hex('#60A5FA')));
}

function drawOpecScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x + w, y + h, [[0, hex('#111827')], [1, hex('#1F2937')]]));
  // Horizon pipeline & pressure gauge
  c.fillRect(x, y + h - 14, w, 14, solid(hex('#0F172A')));
  c.line(x + 8, y + h - 22, x + w - 8, y + h - 22, 3.5, hex('#B45309'));
  // Three metallic crude barrels
  for (let i = 0; i < 3; i++) {
    const bx = x + 16 + i * 26;
    c.fillRoundRect(bx, y + 24, 19, 32, 2.5, solid(hex('#334155')));
    c.strokeRoundRect(bx, y + 24, 19, 32, 2.5, 0.8, hex('#64748B'));
    c.line(bx, y + 33, bx + 19, y + 33, 1.6, hex('#F59E0B'));
    c.line(bx, y + 46, bx + 19, y + 46, 1.6, hex('#F59E0B'));
  }
  // Stacked flat output plateau bars
  const gx = x + 108;
  for (let b = 0; b < 4; b++) {
    const bh = b === 3 ? 28 : 22;
    c.fillRect(gx + b * 19, y + h - 14 - bh, 13, bh, solid(b < 3 ? hex('#F59E0B') : hex('#64748B')));
  }
  c.line(gx - 2, y + h - 36, gx + 76, y + h - 36, 1.3, hex('#EF4444'), [3, 2]);
}

function drawChessScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#1E2634')], [1, hex('#334155')]]));
  // Perspective tilted wooden & stone board
  const bx = x + 16;
  const by = y + 30;
  for (let r = 0; r < 4; r++) {
    const rowShift = (3 - r) * 5;
    for (let col = 0; col < 7; col++) {
      const dark = (r + col) % 2 === 1;
      const sx = bx + rowShift + col * 18;
      const sy = by + r * 9;
      c.fillPath(
        new PathBuilder().polygon([[sx, sy], [sx + 18, sy], [sx + 13, sy + 9], [sx - 5, sy + 9]]),
        solid(dark ? hex('#475569') : hex('#EFE8D8')),
      );
    }
  }
  // Upright White King/Queen silhouette
  const kx = bx + 62;
  const ky = by + 18;
  c.fillRect(kx - 4, ky - 14, 8, 16, solid(hex('#FFFFFF')));
  c.fillCircle(kx, ky - 16, 4.5, solid(hex('#FFFFFF')));
  c.line(kx, ky - 24, kx, ky - 19, 1.4, hex('#FACC15'));
  // Toppled Dark King silhouette
  c.fillRect(bx + 94, by + 20, 14, 6, solid(hex('#0F172A')));
  // Analog twin-dial chess clock on right
  c.fillRoundRect(x + w - 42, y + 26, 32, 18, 2.5, solid(hex('#78350F')));
  c.fillCircle(x + w - 33, y + 35, 5, solid(hex('#F8FAFC')));
  c.fillCircle(x + w - 19, y + 35, 5, solid(hex('#F8FAFC')));
}

function drawDavisCupScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, solid(hex('#0F2D54')));
  // Blue Bologna indoor hardcourt in trapezoid perspective
  c.fillPath(new PathBuilder().polygon([[x + 8, y + h], [x + 36, y + 28], [x + w - 36, y + 28], [x + w - 8, y + h]]), solid(hex('#1D64B2')));
  // White court tramlines
  c.line(x + 28, y + h, x + 48, y + 28, 1.5, hex('#FFFFFF'));
  c.line(x + w - 28, y + h, x + w - 48, y + 28, 1.5, hex('#FFFFFF'));
  // Net across center
  c.fillRect(x + 18, y + 40, w - 36, 9, solid(hex('#E2E8F0', 110)));
  c.line(x + 18, y + 40, x + w - 18, y + 40, 2, hex('#FFFFFF'));
  // Italian perimeter wall ribbon
  c.fillRect(x + 8, y + h - 8, (w - 16) / 3, 5, solid(hex('#009246')));
  c.fillRect(x + 8 + (w - 16) / 3, y + h - 8, (w - 16) / 3, 5, solid(hex('#FFFFFF')));
  c.fillRect(x + 8 + ((w - 16) * 2) / 3, y + h - 8, (w - 16) / 3, 5, solid(hex('#CE2B37')));
  // Optic yellow ball & trophy silhouette right
  c.fillCircle(x + 88, y + 33, 5.5, solid(hex('#CCFF00')));
  c.fillRect(x + w - 30, y + 24, 14, 12, solid(hex('#FACC15')));
  c.fillRect(x + w - 26, y + 36, 6, 6, solid(hex('#EAB308')));
}

function drawUkraineScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#0E1624')], [1, hex('#233247')]]));
  // Dnipro 16-floor residential block
  const bx = x + 36;
  c.fillRect(bx, y + 10, 60, h - 10, solid(hex('#334155')));
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 4; col++) {
      const fire = row === 1 && col >= 1;
      const lit = row >= 3 && col === 0;
      c.fillRect(bx + 6 + col * 13, y + 14 + row * 11, 8, 6, solid(fire ? hex('#F97316') : lit ? hex('#FEF08A') : hex('#475569')));
    }
  }
  c.fillCircle(bx + 42, y + 26, 11, solid(hex('#EF4444', 200)));
  c.fillCircle(bx + 54, y + 19, 10, solid(hex('#1F2937', 210)));
  // Ukrainian flag bars + crossed camera secrecy emblem right
  c.fillRect(x + 10, y + 26, 14, 7, solid(hex('#005BBB')));
  c.fillRect(x + 10, y + 33, 14, 7, solid(hex('#FFD500')));
  c.fillRoundRect(x + w - 52, y + 32, 34, 24, 4, solid(hex('#1E293B')));
  c.fillCircle(x + w - 35, y + 44, 7, solid(hex('#94A3B8')));
  c.line(x + w - 48, y + 53, x + w - 22, y + 35, 2.2, hex('#EF4444'));
}

function drawRedSeaScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#182438')], [0.65, hex('#233C57')], [1, hex('#0E314A')]]));
  c.fillRect(x, y + h * 0.65, w, h * 0.35, solid(hex('#0B253A')));
  // Jeddah port cranes & container hulls
  for (let c0 = 0; c0 < 2; c0++) {
    const cx = x + 124 + c0 * 24;
    c.line(cx, y + h * 0.65, cx, y + 26, 2, hex('#F97316'));
    c.line(cx - 10, y + 30, cx + 12, y + 24, 1.5, hex('#FB923C'));
  }
  // Threat missile arc vs Interceptor arc
  c.line(x + 18, y + 48, x + 98, y + 24, 1.8, hex('#EF4444'), [3, 2]);
  c.line(x + 74, y + 54, x + 98, y + 24, 2.2, hex('#22C55E'));
  c.fillCircle(x + 98, y + 24, 6, solid(hex('#FACC15', 220)));
  // Pakistan & Saudi defense green shield
  c.fillRoundRect(x + 14, y + 26, 22, 16, 2, solid(hex('#01411C')));
  c.fillRect(x + 14, y + 26, 6, 16, solid(hex('#F8FAFC')));
}

function drawVaticanScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#33588F')], [0.65, hex('#87A8D0')], [1, hex('#E8D7BC')]]));
  const g = y + h - 8;
  c.fillRect(x, g, w, 8, solid(hex('#D5C6AA')));
  // St. Peter Basilica cupola & facade
  const cx = x + w * 0.5;
  c.fillPath(new PathBuilder().arc(cx, g - 26, 22, 24, Math.PI, Math.PI * 2, true).close(), solid(hex('#94A3B8')));
  c.line(cx, g - 50, cx, g - 58, 1.5, hex('#FACC15'));
  c.fillRect(cx - 46, g - 26, 92, 26, solid(hex('#EDE3CE')));
  for (let i = 0; i < 6; i++) c.fillRect(cx - 34 + i * 13, g - 22, 4, 18, solid(hex('#CBD5E1')));
  // Bernini Colonnades & Piazza obelisk
  c.fillRect(x + 12, g - 15, 36, 15, solid(hex('#DFD2BA')));
  c.fillRect(x + w - 48, g - 15, 36, 15, solid(hex('#DFD2BA')));
  c.fillRect(cx - 2, g - 20, 4, 20, solid(hex('#B45309')));
  // White dove wing high right
  c.fillPath(new PathBuilder().polygon([[cx + 42, y + 26], [cx + 56, y + 21], [cx + 49, y + 31]]), solid(hex('#FFFFFF')));
}

function drawSudanScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#58301B')], [0.68, hex('#C26B38')], [1, hex('#DFB17E')]]));
  const g = y + h - 10;
  c.fillRect(x, g, w, 10, solid(hex('#8D5A36')));
  // Sahel acacia & Kordofan market stalls
  c.fillRect(x + 20, g - 22, 34, 22, solid(hex('#78350F')));
  c.fillRect(x + 62, g - 18, 36, 18, solid(hex('#92400E')));
  c.fillRect(x + 108, g - 13, 38, 13, solid(hex('#451A03'))); // damaged pickup truck
  c.fillCircle(x + 122, g - 18, 9, solid(hex('#EA580C', 220)));
  c.fillCircle(x + 126, g - 30, 12, solid(hex('#374151', 200)));
  // Twin strike drones overhead
  for (const [dx, dy] of [[x + 56, y + 26], [x + 148, y + 28]]) {
    c.line(dx - 11, dy, dx + 11, dy, 2, hex('#111827'));
    c.line(dx, dy - 6, dx, dy + 6, 1.8, hex('#111827'));
  }
}

function drawBangladeshScene(c: Canvas2D, font: FontRenderer, x: number, y: number, w: number, h: number): void {
  void font;
  c.fillRect(x, y, w, h, linGrad(x, y, x, y + h, [[0, hex('#0E3B43')], [0.58, hex('#155E75')], [1, hex('#0C3649')]]));
  // Padma bridge steel spans in twilight background
  c.line(x, y + 30, x + w, y + 30, 2, hex('#64748B'));
  for (let p = 0; p < 4; p++) c.fillRect(x + 24 + p * 44, y + 30, 5, 14, solid(hex('#475569')));
  // Water waves
  c.fillRect(x, y + h * 0.56, w, h * 0.44, solid(hex('#0A3242')));
  // White-orange Coast Guard cutter
  c.fillPath(new PathBuilder().polygon([[x + 16, y + h - 10], [x + 88, y + h - 10], [x + 96, y + h - 22], [x + 22, y + h - 22]]), solid(hex('#F8FAFC')));
  c.fillRect(x + 34, y + h - 32, 28, 10, solid(hex('#EA580C')));
  c.fillRect(x + 68, y + h - 21, 10, 8, solid(hex('#DC2626')));
  // Spotlight beam onto intercepted wooden migrant trawler
  c.fillPath(new PathBuilder().polygon([[x + 62, y + h - 28], [x + 132, y + h - 22], [x + 132, y + h - 8]]), solid(hex('#FEF08A', 75)));
  c.fillPath(new PathBuilder().polygon([[x + 118, y + h - 10], [x + 174, y + h - 10], [x + 168, y + h - 19], [x + 122, y + h - 19]]), solid(hex('#78350F')));
  for (let p = 0; p < 6; p++) c.fillCircle(x + 128 + p * 6, y + h - 22, 2.2, solid(hex('#F97316')));
}

// ---------- Sunday, 29 November 2026 Verified Dataset (44 Stories · 12 Regions) ----------

const HERO_STORIES: readonly IllustratedStory[] = [
  {
    num: 1,
    city: 'MADRID',
    region: 'EUROPE',
    topic: 'ELECTIONS',
    headline: 'Spain right nears 176 as vote surges',
    line: 'RTVE poll: PP 32.2% (129-134), PSOE 119-124, Vox 44-48. (RTVE)',
    why: 'Right bloc 175-184; 68.15% 18:00 turnout',
    statBadge: 'PP 129-134',
    badgeColor: hex('#B91C1C'),
    sure: 'CONFIRMED',
    lon: -3.7,
    lat: 40.4,
    drawScene: drawSpainElectionScene,
  },
  {
    num: 2,
    city: 'BERN',
    region: 'EUROPE',
    topic: 'REFERENDUM',
    headline: 'Swiss ease arms ban for 36 allies',
    line: '54.3% YES backs War Materiel shift; fireworks curb 60%. (Guard.)',
    why: 'Ukraine transfers still barred; ~48% turnout',
    statBadge: '54.3% YES',
    badgeColor: hex('#15803D'),
    sure: 'OFFICIAL',
    lon: 7.4,
    lat: 46.9,
    drawScene: drawSwissVoteScene,
  },
  {
    num: 3,
    city: 'HORMUZ',
    region: 'MID. EAST',
    topic: 'SHIPPING',
    headline: 'IRGC claims Hormuz tankships hit in mines',
    line: 'IRGC claims 2 hit; Iran says US hit Sirik boat. (Press TV, JMIC)',
    why: 'JMIC logs 17 tankers struck since Nov 1',
    statBadge: '2 TANKERS',
    badgeColor: hex('#991B1B'),
    sure: 'CLAIM',
    lon: 56.3,
    lat: 26.5,
    drawScene: drawHormuzScene,
  },
];

const GRID_STORIES: readonly IllustratedStory[] = [
  {
    num: 4,
    city: 'LUSAIL',
    region: 'GLOBAL',
    topic: 'SPORT · F1',
    headline: 'Antonelli wins Qatar GP; 1-2',
    line: 'Russell hits debris; RB/McLaren tied 456. (F1, AJ)',
    statBadge: '10TH WIN',
    badgeColor: hex('#0F766E'),
    sure: 'OFFICIAL',
    lon: 51.4,
    lat: 25.5,
    drawScene: drawQatarF1Scene,
  },
  {
    num: 5,
    city: 'CANAVERAL',
    region: 'SPACE',
    topic: 'SCIENCE',
    headline: 'SpaceX lifts Cygnus XL cargo',
    line: 'NG-25 S.S. Lovell orbits at 15:47 UTC. (NASA)',
    statBadge: '11,000 LBS',
    badgeColor: hex('#1D4ED8'),
    sure: 'OFFICIAL',
    lon: -80.6,
    lat: 28.5,
    drawScene: drawSpaceXScene,
  },
  {
    num: 6,
    city: 'OPEC+',
    region: 'GLOBAL',
    topic: 'ENERGY',
    headline: 'OPEC+ freezes 2027 quotas',
    line: 'Iraq disputes baselines; talks shift to Mar. (OPEC)',
    statBadge: 'HELD',
    badgeColor: hex('#92400E'),
    sure: 'OFFICIAL',
    lon: 16.4,
    lat: 48.2,
    drawScene: drawOpecScene,
  },
  {
    num: 7,
    city: 'GENEVA',
    region: 'EUROPE',
    topic: 'CHESS',
    headline: 'Sindarov tops Gukesh in G5',
    line: '47-move victory takes 3-2 match lead. (FIDE)',
    statBadge: '3 - 2 LEAD',
    badgeColor: hex('#374151'),
    sure: 'OFFICIAL',
    lon: 6.1,
    lat: 46.2,
    drawScene: drawChessScene,
  },
  {
    num: 8,
    city: 'BOLOGNA',
    region: 'EUROPE',
    topic: 'TENNIS',
    headline: 'Alcaraz forces Davis Cup decider',
    line: 'Beats Cobolli 6-2, 7-6(4) after Musetti 1-0. (ITF)',
    statBadge: 'TIED 1-1',
    badgeColor: hex('#1D4ED8'),
    sure: 'OFFICIAL',
    lon: 11.3,
    lat: 44.5,
    drawScene: drawDavisCupScene,
  },
  {
    num: 9,
    city: 'DNIPRO',
    region: 'RUS/UKR',
    topic: 'WAR',
    headline: 'Dnipro hit; Kyiv curbs leaks',
    line: 'Drone fires upper floors; 6-yr-old hurt, decree. (Guard.)',
    statBadge: 'DECREE',
    badgeColor: hex('#991B1B'),
    sure: 'CONFIRMED',
    lon: 35.0,
    lat: 48.5,
    drawScene: drawUkraineScene,
  },
  {
    num: 10,
    city: 'JEDDAH',
    region: 'MID. EAST',
    topic: 'DEFENSE',
    headline: 'Jeddah threat; Pak. troops sent',
    line: 'Houthi warning; Rawalpindi send-off. (Reuters)',
    statBadge: 'MECCA PACT',
    badgeColor: hex('#C2410C'),
    sure: 'REPORTED',
    lon: 46.7,
    lat: 24.7,
    drawScene: drawRedSeaScene,
  },
  {
    num: 11,
    city: 'VATICAN',
    region: 'EUROPE',
    topic: 'RELIGION',
    headline: 'Pope Leo urges Advent peace',
    line: 'Angelus appeals for aid access in war zones. (AP)',
    statBadge: 'ADVENT I',
    badgeColor: hex('#854D0E'),
    sure: 'OFFICIAL',
    lon: 12.4,
    lat: 41.9,
    drawScene: drawVaticanScene,
  },
  {
    num: 12,
    city: 'AL-ADIYA',
    region: 'AFRICA',
    topic: 'SUDAN',
    headline: 'W. Kordofan drones kill 14',
    line: '8 die in market truck, 6 at cafe. (The Hindu)',
    statBadge: '14 DEAD',
    badgeColor: hex('#991B1B'),
    sure: 'REPORTED',
    lon: 28.4,
    lat: 11.7,
    drawScene: drawSudanScene,
  },
  {
    num: 13,
    city: 'SHARIATPUR',
    region: 'S. ASIA',
    topic: 'CRISIS',
    headline: 'Riots erupt; 317 rescued',
    line: 'Awami-BNP clashes; Teknaf boat halted. (AJ)',
    statBadge: '317 SAVED',
    badgeColor: hex('#166534'),
    sure: 'CONFIRMED',
    lon: 90.4,
    lat: 23.2,
    drawScene: drawBangladeshScene,
  },
];

const DIGEST_STORIES: readonly DigestStory[] = [
  { num: 14, region: 'EUROPE', city: 'London', text: 'UK weighs \u00a3180 BBC fee on Netflix, Prime users', source: 'Guardian', sure: 'REPORTED' },
  { num: 15, region: 'N. AMERICA', city: 'Washington', text: '3M flyers hit storms; FAA AUS stop, SFO 90m', source: 'CNN', sure: 'CONFIRMED' },
  { num: 16, region: 'OCEANIA', city: 'Canberra/NZ', text: 'Bondi hero medal; Ind 246, NZ 133/3 (+243)', source: 'ICC', sure: 'OFFICIAL' },
  { num: 17, region: 'N. AMERICA', city: 'Washington', text: 'WH NEC Hassett defends Nvidia Huang return', source: 'CBS', sure: 'OFFICIAL' },
  { num: 18, region: 'N. AMERICA', city: 'Ottawa', text: 'Police probe Kanata stabbing killing teen', source: 'CBC', sure: 'CONFIRMED' },
  { num: 19, region: 'N. AMERICA', city: 'San Francisco', text: 'NFL Wk 12 Sunday slate: Seahawks at 49ers', source: 'NFL', sure: 'OFFICIAL' },
  { num: 20, region: 'LATIN AM.', city: 'Mexico City', text: 'UN envoy Albanese arrives after C. Rica bar', source: 'AJ', sure: 'CONFIRMED' },
  { num: 21, region: 'LATIN AM.', city: 'Oaxaca', text: 'M4.2 coastal tremor sparks safety checks', source: 'Infobae', sure: 'OFFICIAL' },
  { num: 22, region: 'LATIN AM.', city: 'Quito', text: 'Report warns LatAm journalist safety worsens', source: 'AJ', sure: 'REPORTED' },
  { num: 23, region: 'LATIN AM.', city: 'Dubai/Arg.', text: 'Argentina sweeps pool at HSBC Dubai Sevens', source: 'AsiaRugby', sure: 'OFFICIAL' },
  { num: 24, region: 'EUROPE', city: 'Sarajevo', text: 'Bosnia expels 4 Iranians (3 envoys) on spying', source: 'AJ', sure: 'CONFIRMED' },
  { num: 25, region: 'EUROPE', city: 'Tallinn', text: 'Estonia PM urges EU ban on Russian athletes', source: 'Guardian', sure: 'OFFICIAL' },
  { num: 26, region: 'EUROPE', city: 'London Fin.', text: 'Thames Water golden share; DB cuts EU GDP lift', source: 'Guardian', sure: 'REPORTED' },
  { num: 27, region: 'EUROPE', city: 'London PL', text: 'Arsenal 2-2 City (Timber 83\'); Everton 1-1 Liv.', source: 'TSN', sure: 'OFFICIAL' },
  { num: 28, region: 'RUS/UKR', city: 'Tripoli', text: 'Libya recalls Kyiv envoy over Benghazi raid', source: 'AA', sure: 'OFFICIAL' },
  { num: 29, region: 'RUS/UKR', city: 'Kyiv', text: 'Ukraine widens winter grid defense & demining', source: 'MoD UA', sure: 'CLAIM' },
  { num: 30, region: 'MID. EAST', city: 'Surif', text: 'Settlers torch ~30 cars & power poles near Hebron', source: 'AA', sure: 'CONFIRMED' },
  { num: 31, region: 'MID. EAST', city: 'Gaza / UN', text: 'Guterres marks Palestine Solidarity Day rallies', source: 'TRT', sure: 'OFFICIAL' },
  { num: 32, region: 'MID. EAST', city: 'Aden', text: 'Coalition: UN truce could end Yemen war soon', source: 'Reuters', sure: 'CONFIRMED' },
  { num: 33, region: 'AFRICA', city: 'Soweto', text: '35 faith groups pack FNB Stadium for Prayer Day', source: 'SABC', sure: 'CONFIRMED' },
  { num: 34, region: 'AFRICA', city: 'Lumma', text: 'Borgu armed raid kills 14, torches Niger homes', source: 'QNA', sure: 'CONFIRMED' },
  { num: 35, region: 'AFRICA', city: 'Laikipia', text: 'Ol Pejeta CEO held with illicit arms & tusks', source: 'Pulse KE', sure: 'CONFIRMED' },
  { num: 36, region: 'S. ASIA', city: 'New Delhi', text: 'Modi targets youth addiction; INDIA bloc meets', source: 'Hindu', sure: 'OFFICIAL' },
  { num: 37, region: 'E. ASIA', city: 'Taiyuan', text: 'China Long March-6C orbits 4 sats at 03:53 UTC', source: 'Xinhua', sure: 'OFFICIAL' },
  { num: 38, region: 'E. ASIA', city: 'Beijing', text: 'TAO reiterates Taiwan stance after local polls', source: 'AJ', sure: 'OFFICIAL' },
  { num: 39, region: 'E. ASIA', city: 'Seoul', text: 'Reports flag Kim-Xi Dec meet; NIS denies leak', source: 'Kyodo/JT', sure: 'REPORTED' },
  { num: 40, region: 'E. ASIA', city: 'Tokyo', text: 'S. Koreans head to Japan for Mounjaro supply', source: 'JapanTimes', sure: 'REPORTED' },
  { num: 41, region: 'SE ASIA', city: 'Tobelo', text: 'USGS logs M5.4 Halmahera quake, 35 km deep', source: 'USGS', sure: 'OFFICIAL' },
  { num: 42, region: 'SE ASIA', city: 'Kudus', text: 'Garuda Pertiwi beat Bhutan 2-0; KORPRI 55th', source: 'Detik', sure: 'OFFICIAL' },
  { num: 43, region: 'OCEANIA', city: 'Hicks Bay', text: 'USGS logs M5.5 & M5.1 NZ East Cape tremors', source: 'USGS/QNA', sure: 'OFFICIAL' },
  { num: 44, region: 'SPACE', city: 'Tiangong', text: 'Shenzhou-23 readies return with Pak. astronaut', source: 'SpacePol', sure: 'OFFICIAL' },
];

// ---------- Detailed 15-Polygon Dark Atlas Map Renderer ----------

function lonLatToXY(lon: number, lat: number, mx: number, my: number, mw: number, mh: number): [number, number] {
  const x = mx + ((lon + 170) / 355) * mw;
  const clampedLat = Math.max(-56, Math.min(76, lat));
  const y = my + ((76 - clampedLat) / 132) * mh;
  return [x, y];
}

const CONTINENTS: readonly (readonly [number, number][])[] = [
  // North America
  [[-168, 65], [-152, 71], [-128, 70], [-95, 72], [-78, 64], [-64, 58], [-55, 51], [-66, 44], [-75, 36], [-80, 26], [-83, 29], [-90, 29], [-97, 26], [-90, 21], [-87, 21], [-83, 9], [-93, 14], [-105, 19], [-112, 29], [-117, 32], [-125, 48], [-145, 60]],
  // Greenland
  [[-54, 60], [-42, 60], [-20, 72], [-32, 76], [-62, 75], [-58, 68]],
  // Cuba
  [[-85, 22], [-74, 20], [-76, 22], [-84, 23]],
  // South America
  [[-80, 10], [-71, 12], [-61, 10], [-50, 1], [-35, -6], [-40, -22], [-53, -34], [-65, -43], [-68, -55], [-75, -46], [-72, -19], [-81, -5]],
  // Great Britain & Ireland
  [[-10, 52], [-6, 55], [-5, 58], [-2, 58], [1.5, 52], [-5, 50], [-8, 52]],
  // Europe + Eurasia (distinct Iberia, Italy, Balkans, Scandinavia, India, Malay)
  [[-9, 37], [-9, 43], [-2, 43], [-4, 48], [2, 51], [8, 54], [6, 61], [18, 69], [30, 71], [48, 68], [68, 72], [105, 74], [142, 70], [176, 65], [160, 58], [142, 49], [134, 42], [128, 35], [121, 39], [121, 24], [108, 20], [104, 2], [99, 13], [92, 22], [80, 9], [77, 8], [72, 21], [62, 25], [56, 26], [49, 29], [40, 36], [35, 36], [27, 40], [22, 37], [18, 41], [14, 44], [16, 38], [12, 41], [8, 44], [3, 42], [-5, 36]],
  // Arabian Peninsula + Red Sea gap
  [[34, 30], [49, 29], [56, 26], [59, 22], [52, 16], [44, 12], [41, 19], [35, 28]],
  // Africa
  [[-17, 15], [-6, 36], [11, 37], [25, 32], [33, 31], [43, 12], [51, 11], [41, -4], [40, -14], [35, -26], [26, -34], [18, -35], [15, -24], [12, -12], [9, 4], [2, 6], [-8, 5], [-16, 11]],
  // Madagascar
  [[44, -25], [49, -12], [50, -16], [47, -25]],
  // Japan
  [[130, 31], [136, 34], [141, 40], [145, 44], [140, 41], [135, 36]],
  // Sumatra
  [[95, 5], [106, -5], [104, -6], [96, 1]],
  // Java
  [[105, -6], [114, -7], [114, -8.5], [105, -7.5]],
  // Borneo + Sulawesi
  [[109, -3], [117, 6], [118, -1], [112, -3]],
  // Philippines
  [[120, 18], [126, 8], [124, 6], [121, 14]],
  // Australia + NZ
  [[114, -22], [122, -17], [131, -12], [142, -11], [146, -18], [153, -28], [149, -37], [138, -36], [128, -32], [115, -34]],
  [[173, -35], [178, -38], [171, -46], [167, -44]],
];

function drawDarkAtlasMap(
  c: Canvas2D,
  font: FontRenderer,
  allPictured: readonly IllustratedStory[],
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  c.fillRoundRect(x, y, w, h, 4, solid(hex('#0E1621')));
  c.strokeRoundRect(x, y, w, h, 4, 1, hex('#29374B'));
  font.drawText(c, 'WHERE IT HAPPENED', x + 9, y + 6, 9.4, hex('#F8FAFC'), { bold: true });
  font.drawText(c, 'PINS #1-13', x + w - 9, y + 7, 8.2, hex('#93C5FD'), { bold: true, align: 'right' });

  const mx = x + 6;
  const my = y + 21;
  const mw = w - 12;
  const mh = h - 72;
  c.fillRoundRect(mx, my, mw, mh, 3, solid(hex('#0B1B2E')));

  for (const lat of [-30, 0, 30, 60]) {
    const [, gy] = lonLatToXY(0, lat, mx, my, mw, mh);
    c.line(mx, gy, mx + mw, gy, 0.7, hex('#1D354D'));
  }
  for (const lon of [-120, -60, 0, 60, 120]) {
    const [gx] = lonLatToXY(lon, 0, mx, my, mw, mh);
    c.line(gx, my, gx, my + mh, 0.7, hex('#1D354D'));
  }

  for (const poly of CONTINENTS) {
    const pts = poly.map(([lon, lat]) => lonLatToXY(lon, lat, mx, my, mw, mh));
    const pb = new PathBuilder().polygon(pts, true);
    c.fillPath(pb, solid(hex('#44607C')), 4);
    c.strokePath(pb, 0.85, hex('#84A3C1'));
  }

  const offsets: Record<number, [number, number]> = {
    1: [-8, 3],
    2: [-2, -6],
    3: [10, -2],
    4: [4, 9],
    6: [6, -6],
    7: [-10, 2],
    8: [3, 2],
    9: [12, -2],
    10: [-7, 5],
    11: [1, 10],
  };

  for (const st of allPictured) {
    const [px0, py0] = lonLatToXY(st.lon, st.lat, mx, my, mw, mh);
    const off = offsets[st.num] ?? [0, 0];
    const px = px0 + off[0];
    const py = py0 + off[1];
    const rc = regionColor(st.region);
    c.fillCircle(px, py, 6.2, solid(hex('#0B111A')));
    c.fillCircle(px, py, 5.1, solid(rc));
    font.drawText(c, String(st.num), px, py - 3.6, 6.8, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.9 });
  }

  const ky = y + h - 46;
  c.line(x + 8, ky, x + w - 8, ky, 0.8, hex('#243447'));
  font.drawText(c, 'CONFIDENCE KEY', x + 9, ky + 4, 8.2, hex('#CBD5E1'), { bold: true });
  const keys: readonly { lvl: SureLevel; label: string; col: number; row: number }[] = [
    { lvl: 'OFFICIAL', label: 'Primary record', col: 0, row: 0 },
    { lvl: 'CONFIRMED', label: '2+ wire outlets', col: 1, row: 0 },
    { lvl: 'REPORTED', label: 'Single outlet', col: 0, row: 1 },
    { lvl: 'CLAIM', label: 'One-side claim', col: 1, row: 1 },
  ];
  for (const k of keys) {
    const kx = x + 9 + k.col * 132;
    const ry = ky + 16 + k.row * 14;
    const sty = sureStyle(k.lvl);
    c.fillRoundRect(kx, ry, 48, 11, 2, solid(sty.border));
    font.drawText(c, k.lvl, kx + 24, ry + 1.8, 6.8, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.88 });
    font.drawText(c, k.label, kx + 52, ry + 1.5, 7.6, hex('#CBD5E1'), { cond: 0.94 });
  }
}

// ---------- Card Drawing Helpers (All 13 Cards >= 16px Bold Headlines) ----------

function drawHeroCard(
  c: Canvas2D,
  font: FontRenderer,
  st: IllustratedStory,
  x: number,
  y: number,
  w: number,
  h: number,
  headlineSize: number,
): void {
  c.fillRoundRect(x, y, w, h, 4, solid(hex('#FFFDF7')));
  c.strokeRoundRect(x, y, w, h, 4, 1, hex('#C8BFA8'));

  const artH = 96;
  c.pushClip(x + 1, y + 1, w - 2, artH);
  st.drawScene(c, font, x + 1, y + 1, w - 2, artH);
  c.popClip();

  c.fillRoundRect(x + 6, y + 6, 15, 15, 7.5, solid(hex('#0F172A', 228)));
  font.drawText(c, String(st.num), x + 13.5, y + 9, 8.4, hex('#FFFFFF'), { bold: true, align: 'center' });
  const cityW = font.measure(st.city, 8.0, true, false, false, 0.95) + 10;
  c.fillRoundRect(x + 23, y + 6, cityW, 15, 2.5, solid(hex('#0F172A', 215)));
  font.drawText(c, st.city, x + 28, y + 9, 8.0, hex('#FFFFFF'), { bold: true, cond: 0.95 });

  if (st.statBadge) {
    const bw = font.measure(st.statBadge, 7.6, true, false, false, 0.94) + 10;
    c.fillRoundRect(x + w - bw - 6, y + 6, bw, 14, 2.5, solid(st.badgeColor ?? hex('#991B1B')));
    font.drawText(c, st.statBadge, x + w - bw * 0.5 - 6, y + 8.8, 7.6, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.94 });
  }

  const ty = y + artH + 6;
  font.drawText(c, `${st.region} \u00b7 ${st.topic}`, x + 9, ty, 8.2, regionColor(st.region), { bold: true, cond: 0.95 });
  const ss = sureStyle(st.sure);
  const sw = font.measure(st.sure, 7.2, true, false, false, 0.92) + 9;
  c.fillRoundRect(x + w - sw - 7, ty - 1, sw, 12.5, 2, solid(ss.fill));
  c.strokeRoundRect(x + w - sw - 7, ty - 1, sw, 12.5, 2, 0.75, ss.border);
  font.drawText(c, st.sure, x + w - sw * 0.5 - 7, ty + 1, 7.2, ss.fg, { bold: true, align: 'center', cond: 0.92 });

  const lines = font.wrapText(st.headline, w - 18, headlineSize, true, false, false, 0.97);
  let hy = ty + 14;
  for (let i = 0; i < Math.min(2, lines.length); i++) {
    font.drawText(c, lines[i]!, x + 9, hy, headlineSize, hex('#111827'), { bold: true, cond: 0.97 });
    hy += headlineSize + 2;
  }

  const sumLines = font.wrapText(st.line, w - 18, 9.9, false, false, false, 0.96);
  let sy = hy + 3;
  for (let i = 0; i < Math.min(3, sumLines.length); i++) {
    font.drawText(c, sumLines[i]!, x + 9, sy, 9.9, hex('#374151'), { cond: 0.96 });
    sy += 12.0;
  }

  if (st.why) {
    c.line(x + 9, y + h - 20, x + w - 9, y + h - 20, 0.7, hex('#E5DEC9'));
    font.drawText(c, st.why, x + 9, y + h - 15.5, 8.6, hex('#7F1D1D'), { italic: true, bold: false, cond: 0.94 });
  }
}

function drawGridCard(
  c: Canvas2D,
  font: FontRenderer,
  st: IllustratedStory,
  x: number,
  y: number,
  w: number,
  h: number,
  artH: number,
  headlineSize: number,
  summarySize: number,
): void {
  c.fillRoundRect(x, y, w, h, 4, solid(hex('#FFFDF7')));
  c.strokeRoundRect(x, y, w, h, 4, 1, hex('#C8BFA8'));

  c.pushClip(x + 1, y + 1, w - 2, artH);
  st.drawScene(c, font, x + 1, y + 1, w - 2, artH);
  c.popClip();

  c.fillRoundRect(x + 5, y + 5, 15, 15, 7.5, solid(hex('#0F172A', 228)));
  font.drawText(c, String(st.num), x + 12.5, y + 8, 8.2, hex('#FFFFFF'), { bold: true, align: 'center' });
  const cw = font.measure(st.city, 7.6, true, false, false, 0.94) + 10;
  c.fillRoundRect(x + 22, y + 5, cw, 15, 2.5, solid(hex('#0F172A', 212)));
  font.drawText(c, st.city, x + 27, y + 8, 7.6, hex('#FFFFFF'), { bold: true, cond: 0.94 });

  if (st.statBadge) {
    const bw = font.measure(st.statBadge, 7.2, true, false, false, 0.92) + 9;
    c.fillRoundRect(x + w - bw - 5, y + 5, bw, 14, 2.5, solid(st.badgeColor ?? hex('#374151')));
    font.drawText(c, st.statBadge, x + w - bw * 0.5 - 5, y + 7.6, 7.2, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.92 });
  }

  const ty = y + artH + 5;
  font.drawText(c, `${st.region} \u00b7 ${st.topic}`, x + 8, ty, 7.9, regionColor(st.region), { bold: true, cond: 0.94 });
  const ss = sureStyle(st.sure);
  const sw = font.measure(st.sure, 6.9, true, false, false, 0.9) + 8;
  c.fillRoundRect(x + w - sw - 6, ty - 1, sw, 11.5, 2, solid(ss.fill));
  c.strokeRoundRect(x + w - sw - 6, ty - 1, sw, 11.5, 2, 0.7, ss.border);
  font.drawText(c, st.sure, x + w - sw * 0.5 - 6, ty + 1, 6.9, ss.fg, { bold: true, align: 'center', cond: 0.9 });

  const hLines = font.wrapText(st.headline, w - 16, headlineSize, true, false, false, 0.96);
  let hy = ty + 13;
  for (let i = 0; i < Math.min(3, hLines.length); i++) {
    font.drawText(c, hLines[i]!, x + 8, hy, headlineSize, hex('#111827'), { bold: true, cond: 0.96 });
    hy += headlineSize + 2;
  }

  const sLines = font.wrapText(st.line, w - 16, summarySize, false, false, false, 0.96);
  let sy = hy + 3;
  for (let i = 0; i < Math.min(3, sLines.length); i++) {
    if (sy + summarySize > y + h - 4) break;
    font.drawText(c, sLines[i]!, x + 8, sy, summarySize, hex('#374151'), { cond: 0.96 });
    sy += summarySize + 2.2;
  }
}

// ---------- Broadsheet Composition (3 + 5 + 5 = 13 Cards + 31 Digest = 44 Stories) ----------

function buildBroadsheet(): Canvas2D {
  const c = new Canvas2D(WIDTH, HEIGHT, hex('#F4EFE2'));
  const font = new FontRenderer();

  const allStoriesCount = HERO_STORIES.length + GRID_STORIES.length + DIGEST_STORIES.length;
  const regionCounts = new Map<RegionId, number>();
  for (const r of REGION_META) regionCounts.set(r.id, 0);
  for (const s of [...HERO_STORIES, ...GRID_STORIES, ...DIGEST_STORIES]) {
    regionCounts.set(s.region, (regionCounts.get(s.region) ?? 0) + 1);
  }

  // 1. Top Dark Utility Bar (y: 0..24)
  c.fillRect(0, 0, WIDTH, 24, solid(hex('#0E1621')));
  font.drawText(c, 'THE WORLD CHRONICLE', 14, 5.5, 11, hex('#F8FAFC'), { bold: true });
  c.fillRoundRect(160, 4.5, 90, 15, 2.5, solid(hex('#991B1B')));
  font.drawText(c, 'SUNDAY EDITION', 205, 7, 8, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.94 });
  font.drawText(
    c,
    `${allStoriesCount} DATED STORIES \u00b7 ${REGION_META.length} REGIONS \u00b7 ALL FROM SUNDAY 29 NOVEMBER 2026`,
    WIDTH - 14,
    6.5,
    9.2,
    hex('#FACC15'),
    { bold: true, align: 'right', cond: 0.97 },
  );

  // 2. Broadsheet Masthead Banner (y: 26..96)
  c.fillRect(10, 26, WIDTH - 20, 70, solid(hex('#FAF5E8')));
  c.line(10, 26, WIDTH - 10, 26, 2.2, hex('#141A24'));
  c.line(10, 95, WIDTH - 10, 95, 1.4, hex('#141A24'));
  font.drawText(c, 'Sunday 29 November 2026', WIDTH * 0.5, 29, 41.5, hex('#111827'), {
    bold: true,
    serif: true,
    align: 'center',
    cond: 0.99,
  });
  font.drawText(
    c,
    'RTVE poll: Spain right near 176 as turnout jumps \u00b7 Swiss ease arms ban for 36 allies \u00b7 IRGC: Hormuz tankers ablaze',
    WIDTH * 0.5,
    76,
    11.0,
    hex('#374151'),
    { italic: true, align: 'center', cond: 0.97 },
  );

  // 3. Dynamic Region Pills Bar (y: 98..116)
  let rx = 10;
  const activeRegions = REGION_META.filter((r) => (regionCounts.get(r.id) ?? 0) > 0);
  const pillGap = 4;
  const totalGap = (activeRegions.length - 1) * pillGap;
  const labels = activeRegions.map((r) => `${r.id} ${regionCounts.get(r.id)}`);
  const rawWidths = labels.map((lbl) => font.measure(lbl, 7.6, true, false, false, 0.93) + 12);
  const scaleFactor = (WIDTH - 20 - totalGap) / rawWidths.reduce((a, b) => a + b, 0);
  for (let i = 0; i < activeRegions.length; i++) {
    const r = activeRegions[i]!;
    const pw = rawWidths[i]! * scaleFactor;
    c.fillRoundRect(rx, 99, pw, 16.5, 3, solid(r.color));
    font.drawText(c, labels[i]!, rx + pw * 0.5, 102.5, 7.6, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.93 });
    rx += pw + pillGap;
  }

  // 4. 24H UTC Chronology Ribbon (y: 119..139)
  c.fillRoundRect(10, 119, WIDTH - 20, 20, 3, solid(hex('#141C27')));
  font.drawText(c, 'THE DAY IN UTC', 19, 123.5, 8.8, hex('#FACC15'), { bold: true, cond: 0.95 });
  const utcEvents: readonly [string, string][] = [
    ['01:30', 'Tobelo M5.4'],
    ['03:53', 'China LM-6C'],
    ['11:00', 'Swiss 54.3%'],
    ['15:47', 'Cygnus XL'],
    ['16:00', 'Qatar GP'],
    ['17:00', 'Spain 68.15%'],
    ['19:00', 'RTVE exit poll'],
  ];
  let ux = 114;
  for (const [tm, desc] of utcEvents) {
    font.drawText(c, tm, ux, 123.5, 8.8, hex('#67E8F9'), { bold: true });
    const tw = font.measure(tm, 8.8, true);
    font.drawText(c, desc, ux + tw + 4, 123.5, 8.8, hex('#E2E8F0'), { cond: 0.94 });
    ux += tw + font.measure(desc, 8.8, false, false, false, 0.94) + 17;
  }

  // 5. Tier 1: Hero Trio (#1-3) + THE DAY IN NUMBERS Sidebar (y: 144..380, h: 236)
  const heroY = 144;
  const heroH = 236;
  drawHeroCard(c, font, HERO_STORIES[0]!, 10, heroY, 266, heroH, 18.0);
  drawHeroCard(c, font, HERO_STORIES[1]!, 284, heroY, 248, heroH, 17.8);
  drawHeroCard(c, font, HERO_STORIES[2]!, 540, heroY, 244, heroH, 17.6);

  const kx = 792;
  const kw = 222;
  c.fillRoundRect(kx, heroY, kw, heroH, 4, solid(hex('#0E1621')));
  c.strokeRoundRect(kx, heroY, kw, heroH, 4, 1.2, hex('#D97706'));
  font.drawText(c, 'THE DAY IN NUMBERS', kx + 10, heroY + 8, 9.6, hex('#FDE047'), { bold: true });
  c.line(kx + 10, heroY + 23, kx + kw - 10, heroY + 23, 0.8, hex('#29374B'));

  const kpis: readonly { val: string; sub: string; col: RGBA }[] = [
    { val: '175-184', sub: 'RTVE right bloc (176 needed)', col: hex('#FACC15') },
    { val: '54.3%', sub: 'Swiss YES arms export (36 allies)', col: hex('#4ADE80') },
    { val: '2 Tankers', sub: 'Hormuz mines (17 since Nov 1)', col: hex('#FB7185') },
    { val: '3 - 2', sub: 'Sindarov tops Gukesh in 47 moves', col: hex('#38BDF8') },
    { val: '317', sub: 'Migrants rescued off Teknaf coast', col: hex('#FDBA74') },
  ];
  for (let i = 0; i < kpis.length; i++) {
    const item = kpis[i]!;
    const iy = heroY + 28 + i * 41.0;
    font.drawText(c, item.val, kx + 11, iy, 18.5, item.col, { bold: true, cond: 0.96 });
    font.drawText(c, item.sub, kx + 11, iy + 21, 8.9, hex('#CBD5E1'), { cond: 0.94 });
    if (i < kpis.length - 1) c.line(kx + 11, iy + 36.5, kx + kw - 11, iy + 36.5, 0.6, hex('#1E293B'));
  }

  // 6. Tier 2 & 3: 2 Rows x 5 Cards (#4-13) — 16.0px Bold Headlines + 72px Tall Vector Paintings
  const gridW = 194.4;
  const gridGap = 8;
  for (let i = 0; i < 5; i++) {
    drawGridCard(c, font, GRID_STORIES[i]!, 10 + i * (gridW + gridGap), 386, gridW, 186, 72, 16.0, 9.7);
    drawGridCard(c, font, GRID_STORIES[i + 5]!, 10 + i * (gridW + gridGap), 578, gridW, 186, 72, 16.0, 9.7);
  }

  // 7. Tier 4: 15-Polygon Detailed Dark World Atlas + 2-Column 31-Item Global Digest (y: 770..976, h: 206)
  const botY = 770;
  const botH = 206;
  const allPictured = [...HERO_STORIES, ...GRID_STORIES];
  drawDarkAtlasMap(c, font, allPictured, 10, botY, 276, botH);

  const dx = 294;
  const dw = 720;
  c.fillRoundRect(dx, botY, dw, botH, 4, solid(hex('#FAF5E8')));
  c.strokeRoundRect(dx, botY, dw, botH, 4, 1, hex('#C8BFA8'));
  font.drawText(
    c,
    'ALSO ON SUNDAY 29 NOVEMBER \u2014 31 MORE DATED STORIES',
    dx + 9,
    botY + 5,
    9.4,
    hex('#111827'),
    { bold: true },
  );
  font.drawText(c, 'NUMBERS #14-44 · EVERY ITEM VERIFIED 29 NOV', dx + dw - 9, botY + 6, 8.2, hex('#6B7280'), {
    bold: true,
    align: 'right',
  });
  c.line(dx + 8, botY + 18, dx + dw - 8, botY + 18, 0.8, hex('#D6CCB4'));

  const colW = (dw - 26) * 0.5;
  const rowStep = 11.4;
  for (let i = 0; i < DIGEST_STORIES.length; i++) {
    const item = DIGEST_STORIES[i]!;
    const col = i < 16 ? 0 : 1;
    const row = i < 16 ? i : i - 16;
    const ix = dx + 9 + col * (colW + 10);
    const iy = botY + 21 + row * rowStep;

    c.fillCircle(ix + 5.2, iy + 4.8, 5.0, solid(regionColor(item.region)));
    font.drawText(c, String(item.num), ix + 5.2, iy + 1.4, 6.5, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.88 });

    const cityTxt = `${item.city}:`;
    font.drawText(c, cityTxt, ix + 13.5, iy + 0.4, 8.6, hex('#111827'), { bold: true, cond: 0.94 });
    const cw = font.measure(cityTxt, 8.6, true, false, false, 0.94);

    const srcTxt = `(${item.source})`;
    const sw = font.measure(srcTxt, 7.4, false, false, false, 0.92);
    const bodyX = ix + 16.5 + cw;
    const maxBodyW = colW - (16.5 + cw + sw + 5);
    let body = item.text;
    while (font.measure(body, 8.5, false, false, false, 0.93) > maxBodyW && body.length > 10) {
      body = body.slice(0, -1).trimEnd();
    }
    font.drawText(c, body, bodyX, iy + 0.6, 8.5, hex('#1F2937'), { cond: 0.93 });
    font.drawText(c, srcTxt, ix + colW - 2, iy + 1.2, 7.4, hex('#6B7280'), { align: 'right', cond: 0.92 });
  }

  // 8. Footer: DATE CHECK + Primary Sources (y: 980..1024)
  c.fillRoundRect(10, 980, WIDTH - 20, 26, 3, solid(hex('#FFFBEB')));
  c.strokeRoundRect(10, 980, WIDTH - 20, 26, 3, 1, hex('#991B1B'));
  c.fillRoundRect(14, 983.5, 74, 19, 2.5, solid(hex('#991B1B')));
  font.drawText(c, 'DATE CHECK', 51, 988, 8.4, hex('#FFFFFF'), { bold: true, align: 'center', cond: 0.95 });
  font.drawText(
    c,
    'Every story occurred or was first reported on Sunday 29 Nov 2026. Left out (other days): Taiwan 9-in-1 / Victoria / Afghan blast /',
    94,
    982.5,
    8.2,
    hex('#1F2937'),
    { bold: true, cond: 0.97 },
  );
  font.drawText(
    c,
    'Black Friday $13.1B / LA M5.0 / Macy\'s 100th / Palmeiras (Sat 28); Peru Mi-17 / LATAM E2 (26-27); Duterte ICC trial opens (Mon 30).',
    94,
    993.5,
    8.1,
    hex('#7F1D1D'),
    { cond: 0.97 },
  );

  font.drawText(
    c,
    'Sources (29 Nov): RTVE/Sigma Dos, Interior Min., Fed. Chancellery, OPEC, NASA, F1, FIDE, ITF, USGS, Reuters, AP, Guardian, AJ, EFE \u00b7 Vector art & map.',
    WIDTH * 0.5,
    1010,
    8.3,
    hex('#4B5563'),
    { align: 'center', cond: 0.97 },
  );

  return c;
}

const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outDir, { recursive: true });
const canvas = buildBroadsheet();
const png = encodePNG(canvas);
writeFileSync(join(outDir, 'entry.png'), png);
