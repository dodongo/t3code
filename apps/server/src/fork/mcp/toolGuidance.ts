export const TOOL_GUIDANCE = {
  orchestrator_capabilities:
    "List local profiles and provider catalogs. `profile` checks one; `search` finds models. Overrides use `vendor:model` per `providerByVendor` and the catalog.",
  delegate_task:
    "Start one child agent with `task` and, if the local profile opts in, caller history as background. Copy relevant quotes from the calling thread's user messages into `userWords`. Call `orchestrator_capabilities` only when you don't know the profiles. `profile` sets model, thinking, checkout and skills; override only `target.model` as `vendor:model` and `target.thinking`. Without a profile, prefer native subagents for the same setup. `cwd` sets the folder. Never reroute targets. Save `taskId` for status or cancel. Follow `next`; don't poll. No secrets in `task`.",
  request_secret:
    'Ask the user for a login, token, PIN, pairing code, or sudo password only they can give, instead of asking in chat. One secret per single-line card; never combine values. Open it, don\'t offer it. Returns one-use `secretRef`, or `delivery: "file"` a one-read pipe for its command, e.g. `adb pair <ip:port> "$(cat <file>)"`. Asked how: call now. Sign-in link: `url`. Pasted secret for child/script: `value`. Never from an old thread.',
  create_threads:
    "Create new top-level threads in this checkout, only when the user asks for new threads. Not delegation. One thread or its own worktree: `t3_thread_launch`. Project, branch, and worktree inherit. Start each `prompt` with `User's words:` and `> ` user quotes so it can delegate.",
  t3_thread_send:
    "Send a message to any thread. The target cannot run with broader modes than yours. `mode:'auto'` starts an idle thread, steers a running turn, or queues. `queue`: new turn. `steer`: mid-turn update. `restart`: interrupt and restart. Sending a task or update to your delegated child starts a fresh clock with its profile's time limit. A send to a finished child also returns a new `taskId` and renames the thread to `title` if given. In your reply, name it as its `link` verbatim.",
  t3_thread_launch:
    "Create one new top-level thread, only when the user asks for a new thread; a subagent or delegate is `delegate_task`. Bound to its workspace before the agent starts. Task in `message`, after `User's words:` and `> ` user quotes so it can delegate. Omit `projectId`, model and modes to inherit yours (outside a thread, pass `projectId` or `scratch`); modes cannot exceed yours. After an error or lost reply, retry with the same `clientRequestId`. Follow it with `t3_thread_read` or `t3_thread_wait`. Mention it with its `link`.",
  preview_open:
    "Open a preview tab in this thread and show it. Only for browser work the user asked for, never to check your own edit unasked. Close a tab you opened before you reply unless the user uses it. For a dev server, pass `target` instead of `url`. `open=false` keeps it in the background. Reuses your current tab unless `tabId` or `reuseExistingTab=false` says otherwise. Parallel subagents in one session must each use `reuseExistingTab=false`, then their own returned `tabId`.",
} as const;
