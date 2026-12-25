import { useEffect, useRef } from 'react';
import logo from '@/assets/logo-icon.svg?raw';

/** Light to heavy. */
const RAMP = ' .·:-=+*#%@';
const CELL_W = 9;
const CELL_H = 15;
const FRAME_MS = 1000 / 20;
/** The mark's box in logo-icon.svg: x, y, size. */
const BOX = [21, 21, 85] as const;
const PATH = logo.match(/<path d="([^"]+)"/)?.[1] ?? '';

/** Ink by weight, dim to bright: a few steps, so a frame sets the fill a few times only. */
const INK = ['#1b2250', '#2b3a86', '#3f5bd0', '#6f8cff', '#b4c5ff', '#f3f6ff'];

/**
 * The AgentArea mark in characters, with a slow swell running through it and
 * the field around it; it gathers under the pointer. Still when the user asked
 * for less motion. Decoration only.
 *
 * With `sources`, streams run into the mark from that many points spread down
 * the left edge, and one runs on to the right.
 */
export function AsciiMark({ className, sources = 0 }: { className?: string; sources?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const still = matchMedia('(prefers-reduced-motion: reduce)');
    const pointer = { x: -1e4, y: -1e4 };
    let cols = 0;
    let rows = 0;
    /** how much of each cell the mark covers, 0–1 */
    let mark = new Float32Array(0);
    /** the mark's box, and the canvas, in pixels */
    let at = { left: 0, right: 0, mid: 0, width: 0, height: 0 };

    const layout = () => {
      const { width, height } = canvas.getBoundingClientRect();
      const dpr = devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.font = `12px ${getComputedStyle(canvas).fontFamily}`;
      ctx.textBaseline = 'top';
      cols = Math.ceil(width / CELL_W);
      rows = Math.ceil(height / CELL_H);
      mark = new Float32Array(cols * rows);
      if (!cols || !rows) return;
      // The mark drawn small, 4×4 samples a cell; its alpha is the coverage.
      const small = document.createElement('canvas');
      small.width = cols * 4;
      small.height = rows * 4;
      const s = small.getContext('2d', { willReadFrequently: true });
      if (!s) return;
      const size = Math.min(width * 0.72, height * (sources ? 0.72 : 0.62));
      at = { left: (width - size) / 2, right: (width + size) / 2, mid: height / 2, width, height };
      s.scale((cols * 4) / (cols * CELL_W), (rows * 4) / (rows * CELL_H));
      s.translate((width - size) / 2, (height - size) / 2);
      s.scale(size / BOX[2], size / BOX[2]);
      s.translate(-BOX[0], -BOX[1]);
      s.fill(new Path2D(PATH));
      const { data } = s.getImageData(0, 0, small.width, small.height);
      for (let y = 0; y < small.height; y++)
        for (let x = 0; x < small.width; x++) mark[(y >> 2) * cols + (x >> 2)] += data[(y * small.width + x) * 4 + 3] / 255 / 16;
    };

    /** How strongly a stream passes through this cell, 0–1. */
    const stream = (x: number, y: number, t: number) => {
      if (!sources || (x > at.left && x < at.right)) return 0;
      const pulse = (i: number) => 0.3 + 0.55 * Math.max(0, Math.sin(x * 0.045 - t * 2.6 + i * 1.9)) ** 2;
      const on = (line: number) => Math.abs(y + CELL_H / 2 - line) < CELL_H / 2;
      if (x >= at.right) return on(at.mid) ? pulse(0) : 0;
      const u = x / at.left;
      const ease = u * u * (3 - 2 * u);
      let v = 0;
      for (let i = 0; i < sources; i++) {
        const from = (at.height * (i + 0.5)) / sources;
        if (on(from + (at.mid - from) * ease)) v = Math.max(v, pulse(i));
      }
      return v;
    };

    const draw = (t: number) => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const runs: [string, number, number][][] = INK.map(() => []);
      for (let r = 0; r < rows; r++)
        for (let c = 0; c < cols; c++) {
          const x = c * CELL_W;
          const y = r * CELL_H;
          const swell =
            Math.sin(x * 0.011 + t * 0.55) + Math.sin(y * 0.014 - t * 0.4 + x * 0.004) + Math.sin((x + y) * 0.008 + t * 0.3);
          const near = Math.exp(-((x - pointer.x) ** 2 + (y - pointer.y) ** 2) / 9000);
          const field = 0.13 + 0.075 * swell + near * 0.3;
          const cover = mark[r * cols + c];
          const v = Math.min(1, Math.max(0, field + cover * (0.7 + 0.08 * swell - field * 0.4), stream(x, y, t)));
          const ch = RAMP[Math.round(v * (RAMP.length - 1))];
          if (ch !== ' ') runs[Math.min(INK.length - 1, Math.floor(v * INK.length))].push([ch, x, y]);
        }
      runs.forEach((run, i) => {
        ctx.fillStyle = INK[i];
        for (const [ch, x, y] of run) ctx.fillText(ch, x, y);
      });
    };

    let frame = 0;
    let last = -FRAME_MS;
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < FRAME_MS) return;
      last = now;
      draw(now / 1000);
    };
    const start = () => {
      cancelAnimationFrame(frame);
      if (still.matches) draw(4);
      else frame = requestAnimationFrame(tick);
    };
    const move = (e: PointerEvent) => {
      const box = canvas.getBoundingClientRect();
      pointer.x = e.clientX - box.left;
      pointer.y = e.clientY - box.top;
    };
    const resized = new ResizeObserver(() => {
      layout();
      if (still.matches) draw(4);
    });
    resized.observe(canvas);
    layout();
    start();
    still.addEventListener('change', start);
    window.addEventListener('pointermove', move);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      still.removeEventListener('change', start);
      window.removeEventListener('pointermove', move);
    };
  }, [sources]);

  return <canvas ref={ref} aria-hidden className={className} />;
}
