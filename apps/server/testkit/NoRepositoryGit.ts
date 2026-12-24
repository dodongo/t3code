import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VcsProcess from "../src/vcs/VcsProcess.ts";

/** Answers Git's repository probe with "not a repository" and dies on every other command. */
export const layerNoRepositoryGit = Layer.succeed(VcsProcess.VcsProcess, {
  run: ({ command, args, cwd }) =>
    command === "git" &&
    args.join(" ") === `-C ${cwd} rev-parse --is-inside-work-tree --show-toplevel --git-common-dir`
      ? Effect.succeed({
          exitCode: ChildProcessSpawner.ExitCode(128),
          stdout: "",
          stderr: "fatal: not a git repository\n",
          stdoutTruncated: false,
          stderrTruncated: false,
        })
      : Effect.die(`Unexpected process in ${cwd}: ${command} ${args.join(" ")}`),
});
