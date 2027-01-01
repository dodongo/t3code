import type { GraphNode } from "./graph";

export function graphLayout(nodes: readonly GraphNode[], width: number) {
  const wide = width >= 570;
  const gap = wide ? 132 : Math.min(96, width * 0.27);
  const height = wide ? 98 : 118;
  const pending = new Set(nodes.keys());
  const rows: number[][] = [];
  while (pending.size) {
    const next = (row: number[]) =>
      row
        .flatMap((index) => nodes[index]!.paths.map(({ to }) => to))
        .filter((index) => pending.has(index));
    const row = [...new Set(next(rows.at(-1) ?? []))].slice(0, 2);
    if (!row.length) row.push(pending.values().next().value!);
    pending.delete(row[0]!);
    const second = row[1] ?? next(row)[0];
    if (second !== undefined) {
      row[1] = second;
      pending.delete(second);
    }
    rows.push(row);
  }
  const rowOf = new Map(rows.flatMap((row, r) => row.map((index) => [index, r] as const)));
  type Bands = { min: number; max: number }[][];
  function reserve(bands: Bands, min: number, max: number, clearance = 6) {
    let band = bands.findIndex((spans) =>
      spans.every((span) => span.max + clearance <= min || max + clearance <= span.min),
    );
    if (band < 0) band = bands.push([]) - 1;
    bands[band]!.push({ min, max });
    return band;
  }
  const left: Bands = [];
  const right: Bands = [];
  const links = nodes.flatMap((node, from) => {
    const destinations = new Map<number, string[]>();
    for (const { to, label } of node.paths) {
      const labels = destinations.get(to) ?? [];
      if (label) labels.push(label);
      destinations.set(to, labels);
    }
    return [...destinations].map(([to, labels]) => {
      const startRow = rowOf.get(from)!;
      const endRow = rowOf.get(to)!;
      const delta = endRow - startRow;
      const lane =
        delta > 1
          ? reserve(right, startRow, endRow, 0)
          : delta < -1
            ? reserve(left, endRow, startRow, 0)
            : undefined;
      const route: "unused" | "taken" = node.paths.some(
        (path) => path.to === to && path.passes.length,
      )
        ? "taken"
        : "unused";
      const both = nodes[to]!.paths.some((path) => path.to === from);
      return { from, to, delta, lane, route, both, label: labels.join(" / ") };
    });
  });
  const pad = Math.max(
    wide ? 24 : 6,
    Math.min(width * 0.13, 6 * Math.max(left.length, right.length)),
  );
  const card = Math.max(1, Math.min(240, (width - 2 * pad - gap) / 2));
  const labelWidth = Math.min(100, card);
  const boxes = new Map<number, { x: number; y: number }>();
  const tracks = rows.map((): Bands => []);
  const loops = new Set<number>();
  const loopRadius = 22;
  rows.forEach((row) => {
    const offset = (width - card * row.length - gap * (row.length - 1)) / 2;
    row.forEach((index, col) => boxes.set(index, { x: offset + col * (card + gap), y: 0 }));
  });
  const ports = rows.map(() => [] as number[]);
  for (const { from, to } of links) {
    if (from !== to) continue;
    const center = boxes.get(from)!.x + card / 2;
    const row = rowOf.get(from)!;
    loops.add(row);
    ports[row - 1]?.push(center - loopRadius, center + loopRadius);
  }
  function port(row: number, origin: number, fraction: number) {
    const used = ports[row]!;
    const preferred = origin + fraction * card;
    const inset = Math.min(8, card * 0.08);
    const spacing = Math.min(12, card * 0.1, (card - 2 * inset) / (2 * used.length + 1));
    let x = preferred;
    let distance = Infinity;
    let min = origin + inset;
    used.sort((a, b) => a - b);
    for (const next of [...used, Infinity]) {
      const max = Math.min(origin + card - inset, next - spacing);
      if (min <= max) {
        const candidate = Math.max(min, Math.min(max, preferred));
        if (Math.abs(candidate - preferred) < distance) {
          x = candidate;
          distance = Math.abs(candidate - preferred);
        }
      }
      min = Math.max(min, next + spacing);
    }
    used.push(x);
    return x;
  }
  const vertical = links.map(({ from, to, delta, both, lane }) => {
    if (!delta) return;
    const a = boxes.get(from)!.x;
    const b = boxes.get(to)!.x;
    const down = delta > 0;
    const long = lane !== undefined;
    const direction = long ? Math.sign(delta) : Math.sign(b - a);
    const above = rowOf.get(from)! - (down ? 0 : 1);
    const approach = rowOf.get(to)! - (down ? 1 : 0);
    const column = Math.sign(a - (width - card) / 2);
    const straight = 0.5 + column * 0.2 + (both ? Math.sign(delta) * 0.15 : 0);
    const position = long ? (lane + 0.5) / (down ? right.length : left.length) : 0;
    const side = down ? width - pad * position : pad * position;
    const start = port(above, a, direction ? 0.5 + direction * (long ? 0.41 : 0.31) : straight);
    const end = !direction
      ? start
      : port(approach, b, 0.5 + direction * (long ? 0.41 : down || both ? -0.21 : -0.31));
    const maxWidth = direction ? labelWidth : Math.min(labelWidth, Math.max(48, card * 0.4));
    const middle = long ? (start + side) / 2 : direction ? (a + b + card) / 2 : start;
    const inset = (direction ? pad : 0) + maxWidth / 2;
    const x = Math.max(inset, Math.min(width - inset, middle));
    return { start, end, x, above, approach, side, down, long, maxWidth, band: 0, arrival: 0 };
  });
  const routes = vertical.filter((v) => v !== undefined);
  routes.sort((a, b) => Number(b.long && b.down) - Number(a.long && a.down));
  for (const v of routes) {
    const bend = v.long ? v.side : v.end;
    v.band = reserve(
      tracks[v.above]!,
      Math.min(v.start, bend, v.x - v.maxWidth / 2),
      Math.max(v.start, bend, v.x + v.maxWidth / 2),
    );
    if (v.long)
      v.arrival = reserve(tracks[v.approach]!, Math.min(v.side, v.end), Math.max(v.side, v.end));
  }
  let canvasHeight = 0;
  const stride = wide ? 30 : 40;
  rows.forEach((row, r) => {
    canvasHeight += loops.has(r) ? 54 : 8;
    for (const index of row) boxes.get(index)!.y = canvasHeight;
    canvasHeight += height + (r === rows.length - 1 ? 8 : 24 + stride * tracks[r]!.length);
  });
  const trackY = (row: number, band: number) =>
    boxes.get(rows[row]![0]!)!.y + height + 16 + stride * (band + 0.5);
  const paths = links.map(({ from, to, route, label, both }, index) => {
    const a = boxes.get(from)!;
    const b = boxes.get(to)!;
    const v = vertical[index];
    let d: string;
    let x: number;
    let y: number;
    let maxWidth = labelWidth;
    if (from === to) {
      x = a.x + card / 2;
      y = a.y - 32;
      d = `M${x - loopRadius} ${a.y}v-32h${loopRadius * 2}v32`;
    } else if (!v) {
      const sign = Math.sign(b.x - a.x);
      x = (a.x + b.x + card) / 2;
      y = a.y + height / 2 - (both ? sign * 23 : 0);
      maxWidth = Math.max(1, gap - 24);
      d = `M${a.x + (sign > 0 ? card : 0)} ${y}h${sign * gap}`;
    } else {
      x = v.x;
      maxWidth = v.maxWidth;
      y = trackY(v.above, v.band);
      const start = a.y + (v.down ? height : 0);
      const end = b.y + (v.down ? 0 : height);
      const bend = v.long ? `H${v.side}V${trackY(v.approach, v.arrival)}` : "";
      d = `M${v.start} ${start}V${y}${bend}H${v.end}V${end}`;
    }
    return { from, to, route, d, x, y, maxWidth, label };
  });
  const order = { unused: 0, taken: 1 };
  paths.sort((a, b) => order[a.route] - order[b.route]);
  return { boxes, card, height, links: paths, canvasHeight };
}
