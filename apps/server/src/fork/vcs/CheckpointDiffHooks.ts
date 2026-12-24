import type { VcsError } from "@t3tools/contracts/vcs";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import type * as VcsDriver from "../../vcs/VcsDriver.ts";

type Execute = VcsDriver.VcsDriver["Service"]["execute"];

interface CheckpointDiffs {
  readonly branchTrailers: (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly baseDir: string;
    readonly indexConfig: ReadonlyArray<string>;
    readonly commitEnv: NodeJS.ProcessEnv;
  }) => Effect.Effect<ReadonlyArray<string>>;
  readonly render: (input: {
    readonly input: VcsDriver.VcsDiffCheckpointsInput;
    readonly fromRevision: string;
    readonly toRevision: string;
    readonly diffExclusions: ReadonlyArray<string>;
    readonly rootPrefixArgs: ReadonlyArray<string>;
    readonly diffArgs: (
      from: string,
      to: string,
      prefixArgs: ReadonlyArray<string>,
      format?: "patch" | "numstat",
    ) => ReadonlyArray<string>;
  }) => Effect.Effect<string | undefined, VcsError>;
}

type MakeCheckpointDiffs = (dependencies: {
  readonly execute: Execute;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) => CheckpointDiffs;

const noop: MakeCheckpointDiffs = () => ({
  branchTrailers: () => Effect.succeed([]),
  render: () => Effect.undefined,
});

export class CheckpointDiffHooks extends Context.Service<
  CheckpointDiffHooks,
  MakeCheckpointDiffs
>()("t3/fork/vcs/CheckpointDiffHooks") {
  static readonly noop = Layer.succeed(this, noop);
  static readonly current = Effect.map(
    Effect.serviceOption(this),
    Option.getOrElse(() => noop),
  );
}
