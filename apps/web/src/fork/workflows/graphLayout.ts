import type { GraphNode } from "./graph";

export function graphLayout(nodes: readonly GraphNode[], width: number) {
  const wide = width >= 570;
  const gap = wide ? 48 : 30;
  const pad = wide ? 24 : 12;
  const height = wide ? 98 : 108;
  const columns = wide ? 3 : 2;
  const card = Math.max(1, Math.min(240, (width - 2 * pad - (columns - 1) * gap) / columns));
  const pending = new Set(nodes.keys());
  const next = (row: number[]) =>
    row
      .flatMap((index) => nodes[index]?.paths.map((path) => path.to) ?? [])
      .filter((index) => pending.has(index));
  const rows: number[][] = [];
  const first: number[] = [];
  let head = pending.values().next().value;
  while (head !== undefined && first.length < 3) {
    pending.delete(head);
    first.push(head);
    head = next([head]).at(0);
  }
  if (first.length > columns) rows.push(first.splice(0, 1));
  if (first.length) rows.push(first);
  while (pending.size) {
    const row = [...new Set(next(rows.at(-1) ?? []))].slice(0, 2);
    if (!row.length) row.push(pending.values().next().value!);
    for (const index of row) pending.delete(index);
    rows.push(row);
  }
  const top =
    rows[0]?.some((index) => nodes[index]?.paths.some((path) => path.to === index)) ||
    rows[0]?.length === 3
      ? 30
      : 10;
  const boxes = new Map<number, { x: number; y: number; row: number }>();
  rows.forEach((row, r) => {
    const offset = (width - card * row.length - gap * (row.length - 1)) / 2;
    row.forEach((index, col) =>
      boxes.set(index, { x: offset + col * (card + gap), y: top + r * (height + gap), row: r }),
    );
  });
  let leftLane = 0;
  let rightLane = 0;
  const links = nodes.flatMap((node, from) => {
    const a = boxes.get(from)!;
    return [...new Map(node.paths.map((path) => [path.to, path])).values()].map(
      ({ to, passes }) => {
        const b = boxes.get(to)!;
        const route: "unused" | "latest" | "earlier" =
          passes.length === 0 ? "unused" : passes.at(-1) === node.latestPass ? "latest" : "earlier";
        const sign = Math.sign(b.x - a.x);
        const vertical = Math.sign(b.row - a.row);
        const both = nodes[to]?.paths.some((path) => path.to === from);
        const offset = both ? 11 : 0;
        let d: string;
        if (from === to) {
          d = `M${a.x + card / 2 - 16} ${a.y}c0 -30 32 -30 32 0`;
        } else if (!vertical && Math.abs(b.x - a.x) < (card + gap) * 1.5) {
          d = `M${a.x + (sign > 0 ? card : 0)} ${a.y + height / 2 - sign * offset}h${sign * gap}`;
        } else if (!vertical) {
          const rise = sign > 0 ? 16 : 25;
          d = `M${a.x + card * (0.5 + sign * 0.3)} ${a.y}v-${rise}H${b.x + card * (0.5 + sign * 0.3)}v${rise}`;
        } else if (Math.abs(b.row - a.row) === 1) {
          const x = a.x + card * (0.5 + sign * 0.25) + vertical * offset;
          const end = b.x + card * (0.5 - sign * 0.25) + vertical * offset;
          const y = a.y + (vertical > 0 ? height : 0);
          const dy = vertical * gap;
          d = `M${x} ${y}c0 ${dy * 0.3} ${end - x} ${dy * 0.7} ${end - x} ${dy}`;
        } else {
          const right = vertical > 0;
          const lane = (right ? rightLane++ : leftLane++) % 3;
          const inset = (pad * (lane + 1)) / 4;
          const side = right ? width - inset : inset;
          const port = card * (right ? 0.89 - lane * 0.08 : 0.11 + lane * 0.08);
          const start = a.y + (vertical > 0 ? height : 0);
          const end = b.y + (vertical > 0 ? 0 : height);
          const bend = vertical * gap * (0.4 + 0.1 * lane);
          d = `M${a.x + port} ${start}v${bend}H${side}V${end - bend}H${b.x + port}V${end}`;
        }
        return { from, to, route, d };
      },
    );
  });
  return {
    boxes,
    card,
    height,
    links,
    canvasHeight: top + 10 + rows.length * (height + gap) - gap,
  };
}
