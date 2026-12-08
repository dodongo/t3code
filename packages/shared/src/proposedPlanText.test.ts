import { expect, it } from "vite-plus/test";
import { proposedPlanTitle, stripDisplayedPlanMarkdown } from "./proposedPlanText.ts";

it("takes the plan title from headings outside code", () => {
  for (const [open, inner, close] of [
    ["```bash", "~~~", "```"],
    ["~~~bash", "```", "~~~"],
    ["````bash", "```", "````"],
    ["```html", "<!--", "```"],
    ["```md", "```\u00a0", "``` \t"],
    ["```md\u2028", "example", "```"],
  ]) {
    const code = `${open}\n# Back up database\n${inner}\n# Still code\n${close}\n`;
    expect(proposedPlanTitle(`${code}\n## Real Plan Title\n`)).toBe("Real Plan Title");
  }
  expect(proposedPlanTitle("```bash\n# Back up database\n")).toBeNull();
  expect(proposedPlanTitle("\t# Back up database\n\n## Real Plan Title")).toBe("Real Plan Title");
});

<<<<<<< HEAD
||||||| parent of 2a003dffab (Fork diff v0.1.13..dg/custom)
it("takes the plan title from headings outside HTML comments", () => {
  for (const comment of ["<!--\n```ts\n-->", "<!--\n# Hidden title\n-->", "   <!-- # Hidden -->"]) {
    expect(proposedPlanTitle(`${comment}\n# Release plan`)).toBe("Release plan");
  }
  expect(proposedPlanTitle("<!--\n# Hidden title\n# Release plan")).toBeNull();
});

it("skips empty plan headings without reading into the next line", () => {
  for (const [heading, title] of [
    ["#   \r\n###\t\r\n## ###\r\n## Real Title", "Real Title"],
    ["## # #", "#"],
    ["## ###\t###", "###"],
  ]) {
    const markdown = `${heading}\r\n\r\n## Summary\r\n\r\nBody text`;
    expect(proposedPlanTitle(markdown)).toBe(title);
    expect(stripDisplayedPlanMarkdown(markdown)).toBe("Body text");
  }
});

=======
it("takes the plan title from headings outside HTML comments", () => {
  for (const comment of ["<!--\n```ts\n-->", "<!--\n# Hidden title\n-->", "   <!-- # Hidden -->"]) {
    expect(proposedPlanTitle(`${comment}\n# Release plan`)).toBe("Release plan");
  }
  expect(proposedPlanTitle("<!--\n# Hidden title\n# Release plan")).toBeNull();
});

>>>>>>> 2a003dffab (Fork diff v0.1.13..dg/custom)
it("strips the displayed plan title and summary after leading blank lines", () => {
  const markdown = "\r\n# My Plan\r\n\r\n## Summary\r\n\r\nBody text";
  expect(proposedPlanTitle(markdown)).toBe("My Plan");
  expect(stripDisplayedPlanMarkdown(markdown)).toBe("Body text");
});
