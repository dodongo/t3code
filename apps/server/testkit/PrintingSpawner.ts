import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** A command for {@link layerPrintingSpawner} that prints the given output and exits. */
export const printing = (stdout: string, exitCode = 0, stderr = "") => [
  "print",
  stdout,
  stderr,
  String(exitCode),
];

/** Runs {@link printing} commands in memory, yielding once so concurrent callers overlap. Any other command is not found. */
export const layerPrintingSpawner = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand" || command.command !== "print")
      return Effect.fail(
        PlatformError.systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }),
      );
    const [stdout = "", stderr = "", exitCode] = command.args.map(String);
    const code = ChildProcessSpawner.ExitCode(Number(exitCode));
    const output = Stream.encodeText(Stream.make(stdout));
    const errors = Stream.encodeText(Stream.make(stderr));
    return Effect.as(
      Effect.yieldNow,
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(code),
        exitStatus: Effect.succeed({ _tag: "Exited", code }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: output,
        stderr: errors,
        all: Stream.concat(output, errors),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    );
  }),
);
