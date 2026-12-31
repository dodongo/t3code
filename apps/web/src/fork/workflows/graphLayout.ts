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
  const boxes = new Map<number, { x: number; y: number; row: number }>();
  rows.forEach((row, r) => {
    const offset = (width - card * row.length - gap * (row.length - 1)) / 2;
    row.forEach((index, col) =>
      boxes.set(index, { x: offset + col * (card + gap), y: 10 + r * (height + gap), row: r }),
    );
  });
  const sides = new Set<boolean>();
  const links = nodes.flatMap((node, from) => {
    const a = boxes.get(from)!;
    return [...new Map(node.paths.map((path) => [path.to, path])).values()].map(
      ({ to, passes }) => {
        const b = boxes.get(to)!;
        const route: "unused" | "latest" | "earlier" =
          passes.length === 0 ? "unused" : passes.at(-1) === node.latestPass ? "latest" : "earlier";
        let d: string | undefined;
        if (to !== 0 && from !== to) {
          const sign = Math.sign(b.x - a.x);
          const vertical = Math.sign(b.row - a.row);
          if (a.row === b.row && Math.abs(b.x - a.x) < (card + gap) * 1.5) {
            const both = nodes[to]?.paths.some((path) => path.to === from);
            d = `M${a.x + (sign > 0 ? card : 0)} ${a.y + height / 2 - (both ? sign * 12 : 0)}h${sign * gap}`;
          } else if (Math.abs(b.row - a.row) === 1) {
            const x = a.x + card * (0.5 + sign * 0.23);
            const end = b.x + card * (0.5 - sign * 0.23);
            const y = a.y + (vertical > 0 ? height : 0);
            d = `M${x} ${y}c0 ${vertical * gap * 0.8} ${end - x} ${vertical * gap * 0.2} ${end - x} ${vertical * gap}`;
          } else if (Math.abs(b.row - a.row) > 1) {
            const right = b.x + card / 2 > width / 2;
            const side = right ? width - pad / 2 : pad / 2;
            const y = a.y + height * 0.64;
            const end = b.y + height * 0.64;
            const outside = (box: typeof a) =>
              right ? box.x + card + gap >= width - pad : box.x - gap <= pad;
            if (!sides.has(right) && outside(b)) {
              const start = outside(a)
                ? `M${a.x + (right ? card : 0)} ${y}`
                : `M${a.x + card * (right ? 0.9 : 0.1)} ${a.y + (vertical > 0 ? height : 0)}v${vertical * gap * 0.72}`;
              d = `${start}H${side}V${end}H${b.x + (right ? card : 0)}`;
              sides.add(right);
            }
          }
        }
        return { from, to, route, d };
      },
    );
  });
  return { boxes, card, height, links, canvasHeight: 20 + rows.length * (height + gap) - gap };
}
