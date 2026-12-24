import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as McpSchema from "effect/ai/McpSchema";
import { checkAgentWorkspace } from "./check.ts";

const workspace = checkAgentWorkspace({ request: "default" }).pipe(Effect.orDie);

export const registerWorktreeTools = <E, R>(registration: Layer.Layer<never, E, R>) =>
  Layer.unwrap(
    workspace.pipe(Effect.map((mode) => (mode === "root" ? Layer.empty : registration))),
  );

export const advertiseWorkspace = workspace.pipe(
  Effect.map((mode) => (tool: McpSchema.Tool) => {
    if (mode !== "root") return tool;
    if (tool.name === "create_threads")
      return new McpSchema.Tool({
        ...tool,
        description:
          "Create new top-level threads in this checkout only when the user asks. For one thread use `t3_thread_launch`. For delegation use `delegate_task`. Start each `prompt` with `User's words:` and `> ` user quotes so it can delegate.",
      });
    if (tool.name !== "delegate_task" && tool.name !== "t3_thread_launch") return tool;
    const choices =
      tool.name === "delegate_task"
        ? {
            isolation: {
              type: "string",
              enum: ["shared"],
              description: "Parent checkout. Omit with a profile.",
            },
          }
        : {
            workspaceStrategy: {
              type: "object",
              properties: { type: { type: "string", enum: ["root"] }, branch: { type: "string" } },
              required: ["type"],
              description: "Project checkout (default). For separate checkouts use git-repo.",
            },
          };
    return new McpSchema.Tool({
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: { ...tool.inputSchema.properties, ...choices },
      },
    });
  }),
);
