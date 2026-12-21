import { IssuesToolkit } from "../../mcp/toolkits/issues/tools.ts";
import { PullRequestsToolkit } from "../../mcp/toolkits/pullRequests/tools.ts";

type TrackerTool = keyof typeof IssuesToolkit.tools | keyof typeof PullRequestsToolkit.tools;

const readsAndThreadActions = new Set<string>([
  "list_issues",
  "read_issue",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "pull_request_read",
  "pull_request_list",
  "ci_logs",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "write_pull_request_guides",
  "read_pull_request_guide",
] satisfies TrackerTool[]);

export const allowMcpTool = (name: string) =>
  readsAndThreadActions.has(name) ||
  !(
    name.startsWith("ci_") ||
    Object.hasOwn(IssuesToolkit.tools, name) ||
    Object.hasOwn(PullRequestsToolkit.tools, name)
  );
