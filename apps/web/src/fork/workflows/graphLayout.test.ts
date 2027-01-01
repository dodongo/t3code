import { describe, expect, it } from "vite-plus/test";

import type { GraphNode } from "./graph";
import { graphLayout } from "./graphLayout";

function node(label: string, ...targets: number[]): GraphNode {
  return {
    id: label,
    label,
    history: [],
    visits: [],
    current: false,
    paths: targets.map((to) => ({ to, passes: [] })),
  };
}

const check = node("Check", 1, 3, 2, 4);
check.paths[2] = { to: 2, label: "Action needed", passes: [1] };
check.paths[3] = { to: 4, label: "PR closed", passes: [] };
const monitor = [check, node("Retry", 0), node("Agent", 0, 3), node("Wait", 0), node("Done")];

describe(graphLayout, () => {
  it.each([280, 320, 569, 570, 910])(
    "separates unused and taken branches from the same card at %ipx",
    (width) => {
      const { links } = graphLayout(monitor, width);
      const action = links.find((edge) => edge.label === "Action needed")!;
      const closed = links.find((edge) => edge.label === "PR closed")!;
      expect(action.route).toBe("taken");
      expect(closed.route).toBe("unused");
      const exit = (d: string) => Number(d.slice(1, d.indexOf(" ")));
      expect(exit(closed.d) - exit(action.d)).toBeGreaterThan(6);
      expect(closed.y).toBeLessThan(action.y);
    },
  );

  it.each([280, 296, 336, 569, 910])(
    "keeps straight labels clear of neighboring lines at %ipx",
    (width) => {
      const { links } = graphLayout(monitor, width);
      const later = links.find(({ from, to }) => from === 0 && to === 3)!;
      const elapsed = links.find(({ from, to }) => from === 3 && to === 0)!;
      const complete = links.find(({ from, to }) => from === 2 && to === 0)!;
      const workReturn = Number(complete.d.split("H")[1]!.split("V")[0]);
      expect(elapsed.x + elapsed.maxWidth / 2).toBeLessThan(later.x);
      expect(later.x + later.maxWidth / 2).toBeLessThan(workReturn);
    },
  );

  it("reuses side lanes for disjoint row spans on small screens", () => {
    const nodes = Array.from({ length: 8 }, (_, i) => {
      const start = i * 5;
      return [
        node(`Start ${i}`, start + 1, start + 2, start + 3, start + 4),
        node(`Retry ${i}`),
        node(`Wait ${i}`),
        node(`Run ${i}`),
        node(`End ${i}`),
      ];
    }).flat();
    const { links } = graphLayout(nodes, 320);
    const lanes = links
      .filter(({ from, to }) => to - from === 4)
      .map(({ d }) => d.split("H")[1]!.split("V")[0]);
    expect(lanes).toHaveLength(8);
    expect(new Set(lanes).size).toBe(1);
  });

  it.each([280, 569, 910])("keeps side lanes and arrival segments distinct at %ipx", (width) => {
    const { links, boxes } = graphLayout(
      [check, node("Retry", 0, 4), ...monitor.slice(2, 4), node("Done", 0, 1, 2)],
      width,
    );
    const segments: { axis: string; position: number; min: number; max: number }[] = [];
    const crossRow = links.filter(({ from, to }) => boxes.get(from)!.y !== boxes.get(to)!.y);
    expect(crossRow).toHaveLength(9);
    for (const { d } of crossRow) {
      expect(d).toMatch(/^M[\d.]+ [\d.]+V[\d.]+(?:H[\d.]+V[\d.]+){1,2}$/);
      const [start, ...turns] = d.slice(1).split(/(?=[VH])/);
      let [x = 0, y = 0] = start!.split(" ").map(Number);
      for (const turn of turns) {
        const axis = turn.charAt(0);
        const target = Number(turn.slice(1));
        const position = axis === "V" ? x : y;
        const origin = axis === "V" ? y : x;
        if (origin === target) continue;
        const min = Math.min(origin, target);
        const max = Math.max(origin, target);
        const conflict = segments.find(
          (s) =>
            s.axis === axis && Math.abs(s.position - position) < 2 && s.max > min && s.min < max,
        );
        expect(conflict, d).toBeUndefined();
        segments.push({ axis, position, min, max });
        if (axis === "V") y = target;
        else x = target;
      }
    }
  });
});
