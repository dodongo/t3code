import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** None while agent feedback is off, so users who never opt in pay no context for it. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Omit model and effort when the harness manages them dynamically. */
export function buildRuntimeInstructions(runtime: {
  readonly harness: string;
  readonly instructions?: string | undefined;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}): string {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. T3 Code's MCP server, t3-code, has tools for T3 Code itself, such as threads, delegated tasks, previews, pull requests, and secrets; when a task needs one you don't have yet, search your tools for it. You can embed images, video, and audio using Markdown image syntax with absolute file paths. In mermaid blocks, use plain-text labels with no HTML or Markdown, at most two short lines per node.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  return [runtimeInfo + feedback, workspace, runtime.instructions].filter(Boolean).join("\n\n");
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const sanitizedPaths = workspace.folders.map((folder) => folderPath(folder.path));
  const sep: "/" | "\\" | undefined =
    sanitizedPaths.length < 2
      ? undefined
      : sanitizedPaths.every((p) => p.includes("/") && !p.includes("\\"))
        ? "/"
        : sanitizedPaths.every((p) => p.includes("\\") && !p.includes("/"))
          ? "\\"
          : undefined;
  let root: string | undefined;
  if (sep !== undefined) {
    const firstPath = sanitizedPaths[0]!;
    const firstParts = (
      firstPath.length > 1 && firstPath.endsWith(sep) ? firstPath.slice(0, -1) : firstPath
    ).split(sep);
    let commonLen = firstParts.length - 1;
    for (let idx = 1; idx < sanitizedPaths.length && commonLen >= 2; idx++) {
      const current = sanitizedPaths[idx]!;
      const parts = (
        current.length > 1 && current.endsWith(sep) ? current.slice(0, -1) : current
      ).split(sep);
      const limit = Math.min(commonLen, parts.length - 1);
      let i = 0;
      while (i < limit && firstParts[i] === parts[i]) i++;
      commonLen = i;
    }
    const hasPrefix =
      commonLen >= 2 &&
      firstParts[1] !== "" &&
      (sep === "/" ? firstParts[0] === "" : /^[A-Za-z]:$/.test(firstParts[0] ?? ""));
    if (hasPrefix) root = firstParts.slice(0, commonLen).join(sep);
  }
  const cwd = runtimePolicy.cwd === null ? undefined : folderPath(runtimePolicy.cwd);
  const tail = ["</workspace_folders>"];
  const buildHead = (sharedRoot: string | undefined) => {
    const sameRoot =
      cwd !== undefined &&
      sharedRoot !== undefined &&
      sep !== undefined &&
      (cwd === sharedRoot || (cwd.endsWith(sep) && cwd.slice(0, -1) === sharedRoot));
    return [
      "<workspace_folders>",
      "Multi-folder workspace (run Git commands inside the repo you change; commit each separately).",
      ...(sameRoot
        ? [`- cwd / root: ${sharedRoot}`]
        : [
            ...(cwd === undefined ? [] : [`- cwd: ${cwd}`]),
            ...(sharedRoot === undefined ? [] : [`- root: ${sharedRoot}`]),
          ]),
    ];
  };
  let head = buildHead(root);
  if (
    root !== undefined &&
    byteLength([...head, ...tail].join("\n")) + 32 > WORKSPACE_INSTRUCTIONS_MAX_BYTES
  ) {
    root = undefined;
    head = buildHead(undefined);
  }
  const prefixLen = root === undefined ? 0 : root.length + 1;
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (let index = 0; index < workspace.folders.length; index++) {
    const folder = workspace.folders[index]!;
    const label = folderLabel(folder.name);
    const kind = folder.isGitRepository ? "[git]" : "[folder]";
    const path = sanitizedPaths[index]!;
    const rel = root === undefined ? path : path.slice(prefixLen);
    const entry =
      root !== undefined && rel === label ? `- ${label} ${kind}` : `- ${label} ${kind}: ${rel}`;
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = workspace.folders.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
