import react from "@vitejs/plugin-react";
import { build, type Plugin } from "vite-plus";
import { tailwindPlugins } from "./tailwind";

export function workflowDocument(): Plugin {
  return {
    name: "t3code:workflow-document",
    apply: "build",
    async buildStart() {
      const result = await build({
        configFile: false,
        publicDir: false,
        resolve: { tsconfigPaths: true },
        plugins: [...tailwindPlugins(false), react({ compiler: true })],
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
        build: {
          write: false,
          lib: {
            entry: "src/fork/workflows/workflowDocument.tsx",
            name: "WorkflowDocument",
            formats: ["iife"],
          },
        },
      });
      const files = Array.isArray(result)
        ? result[0]?.output
        : "output" in result
          ? result.output
          : undefined;
      const script = files?.find((file) => file.type === "chunk");
      const css = files?.find((file) => file.type === "asset" && file.fileName.endsWith(".css"));
      if (!script || css?.type !== "asset" || files?.length !== 2)
        throw new Error(
          `Expected self-contained workflow script and styles, got ${files?.map((file) => file.fileName).join(", ")}`,
        );
      this.emitFile({
        type: "asset",
        fileName: "workflow-graph.html",
        source: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css.source}</style></head><body><main id="root" data-environment="__WORKFLOW_ENVIRONMENT__" data-uri="__WORKFLOW_URI__">Loading…</main><script>${script.code.replaceAll(/<\/script/gi, "<\\/script")}</script></body></html>`,
      });
    },
  };
}
