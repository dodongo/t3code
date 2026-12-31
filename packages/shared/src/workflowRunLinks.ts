import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const isEnvironmentId = Schema.is(EnvironmentId);

export interface WorkflowRunLink {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}

/** A relative link to one workflow run, as the web app's `/workflows?env=…&run=…` route spells it. */
export function parseWorkflowRunHref(href: string): WorkflowRunLink | null {
  if (!href.startsWith("/workflows?")) return null;
  const query = href.slice("/workflows?".length).split("#", 1)[0] ?? "";
  const params = new URLSearchParams(query);
  const environmentId = params.get("env");
  const runId = params.get("run");
  if (!isEnvironmentId(environmentId) || !runId?.trim()) return null;
  return { environmentId, runId };
}

export type GraphTarget = { runId: string } | { workflow: string };

export function parseWorkflowGraphUri(uri: string): GraphTarget | null {
  const match = /^ui:\/\/t3-workflow\/(run|definition)\/([^/]+)$/u.exec(uri);
  if (!match?.[2]) return null;
  try {
    const name = decodeURIComponent(match[2]);
    if (encodeURIComponent(name) !== match[2]) return null;
    return match[1] === "run" ? { runId: name } : { workflow: name };
  } catch {
    return null;
  }
}
