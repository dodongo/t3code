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
  const left = new Map<number, number>();
  const right = new Map<number, number>();
  const links = nodes.flatMap((node, from) => {
    const destinations = new Map<number, string[]>();
    for (const { to, label } of node.paths) {
      const labels = destinations.get(to) ?? [];
      if (label) labels.push(label);
      destinations.set(to, labels);
    }
    return [...destinations].map(([to, labels]) => {
      const delta = rowOf.get(to)! - rowOf.get(from)!;
      const lanes = delta > 0 ? right : left;
      if (Math.abs(delta) >= 2 && !lanes.has(to)) lanes.set(to, lanes.size);
      const route: "unused" | "taken" = node.paths.some(
        (path) => path.to === to && path.passes.length,
      )
        ? "taken"
        : "unused";
      return { from, to, delta, route, label: labels.join(" / ") };
    });
  });
  const pad = Math.max(wide ? 24 : 6, Math.min(width * 0.13, 6 * Math.max(left.size, right.size)));
  const card = Math.max(1, Math.min(240, (width - 2 * pad - gap) / 2));
  const labelWidth = Math.min(100, card);
  const boxes = new Map<number, { x: number; y: number }>();
  const tracks = rows.map(() => [] as number[][]);
  const loops = new Set(
    links.filter(({ from, to }) => from === to).map(({ from }) => rowOf.get(from)!),
  );
  rows.forEach((row, r) => {
    const offset = (width - card * row.length - gap * (row.length - 1)) / 2;
    row.forEach((index, col) => boxes.set(index, { x: offset + col * (card + gap), y: 0 }));
  });
  const vertical = links.map(({ from, to, delta }) => {
    if (!delta) return;
    const a = boxes.get(from)!.x;
    const b = boxes.get(to)!.x;
    const down = delta > 0;
    const long = Math.abs(delta) > 1;
    const direction = long ? Math.sign(delta) : Math.sign(b - a);
    const both = nodes[to]!.paths.some((path) => path.to === from);
    const center = Math.sign(width / 2 - a - card / 2);
    const straight = 0.5 - center * 0.09 + (both ? Math.sign(delta) * 0.2 : 0);
    const start = a + card * (direction ? 0.5 + direction * 0.4 : straight);
    const end =
      b +
      card *
        (long
          ? 0.5 + direction * 0.4
          : direction
            ? 0.5 - direction * (down || both ? 0.23 : 0.4)
            : straight);
    const lanes = down ? right : left;
    const lane = long ? (pad * (lanes.get(to)! + 0.5)) / lanes.size : 0;
    const side = down ? width - lane : lane;
    const maxWidth = direction ? labelWidth : Math.min(labelWidth, Math.max(56, card * 0.48));
    const middle = long ? (start + side) / 2 : direction ? (a + b + card) / 2 : start;
    const x = Math.max(pad + maxWidth / 2, Math.min(width - pad - maxWidth / 2, middle));
    const above = rowOf.get(from)! - (down ? 0 : 1);
    const bands = tracks[above]!;
    let band = bands.findIndex((centers) =>
      centers.every((center) => Math.abs(center - x) >= labelWidth + 6),
    );
    if (band < 0) band = bands.push([]) - 1;
    bands[band]!.push(x);
    return { start, end, x, band, above, side, down, long, maxWidth };
  });
  let canvasHeight = 0;
  const stride = wide ? 30 : 40;
  rows.forEach((row, r) => {
    canvasHeight += loops.has(r) ? 54 : 8;
    for (const index of row) boxes.get(index)!.y = canvasHeight;
    canvasHeight += height + (r === rows.length - 1 ? 8 : 24 + stride * tracks[r]!.length);
  });
  const paths = links.map(({ from, to, route, label }, index) => {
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
      d = `M${x - 22} ${a.y}v-32h44v32`;
    } else if (!v) {
      const sign = Math.sign(b.x - a.x);
      const both = nodes[to]!.paths.some((path) => path.to === from);
      x = (a.x + b.x + card) / 2;
      y = a.y + height / 2 - (both ? sign * 23 : 0);
      maxWidth = Math.max(1, gap - 24);
      d = `M${a.x + (sign > 0 ? card : 0)} ${y}h${sign * gap}`;
    } else {
      x = v.x;
      maxWidth = v.maxWidth;
      y = boxes.get(rows[v.above]![0]!)!.y + height + 16 + stride * (v.band + 0.5);
      const start = a.y + (v.down ? height : 0);
      const end = b.y + (v.down ? 0 : height);
      const bend = v.long ? `H${v.side}V${end + (v.down ? -1 : 1) * 12}` : "";
      d = `M${v.start} ${start}V${y}${bend}H${v.end}V${end}`;
    }
    return { from, to, route, d, x, y, maxWidth, label };
  });
  const order = { unused: 0, taken: 1 };
  paths.sort((a, b) => order[a.route] - order[b.route]);
  return { boxes, card, height, links: paths, canvasHeight };
}
