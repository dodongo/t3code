import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { OrchestratorMcpRequestSecretInput } from "@t3tools/contracts/orchestratorMcp";
import { SecretRef } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { realTest } from "../../../testkit/realTest.ts";
import * as SecretPipe from "../../secrets/secretPipe.ts";
import { BROWSER_VALUE_TTL_MS } from "./SecretRequestDelivery.ts";
import {
  projectId,
  threadId,
  turnItemId,
  valuesOf,
  withService,
} from "./SecretRequestDelivery.test-support.ts";

const decodeSecretInput = Schema.decodeUnknownEffect(OrchestratorMcpRequestSecretInput);
const decodeSecretInputExit = Schema.decodeUnknownExit(OrchestratorMcpRequestSecretInput);

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

it.effect("a browser answer stays in memory, never in the store, and can be taken once", () =>
  withService(
    ({ service, stored, dispatched }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "hunter2-password" },
        });
        assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "browser" });
        assert.notInclude(JSON.stringify(dispatched), "hunter2-password");
        assert.isFalse(valuesOf(stored).some((value) => value.includes("hunter2-password")));
        assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));

        const taken = yield* service.takeBrowserValue({ threadId, turnItemId });
        assert.equal(Redacted.value(Option.getOrThrow(taken)), "hunter2-password");
        assert.notInclude(String(Option.getOrThrow(taken)), "hunter2-password");
        assert.isTrue(Option.isNone(yield* service.takeBrowserValue({ threadId, turnItemId })));
      }),
    { delivery: "browser" },
  ),
);

it.effect("a browser value no fill took within a minute is gone", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "hunter2-password" },
        });
        yield* TestClock.adjust(BROWSER_VALUE_TTL_MS + 1);
        assert.isTrue(Option.isNone(yield* service.takeBrowserValue({ threadId, turnItemId })));
      }),
    { delivery: "browser" },
  ),
);

it.effect("a browser answer to a card that closed first is dropped", () =>
  withService(
    ({ service }) =>
      Effect.gen(function* () {
        const error = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "hunter2-password" } })
          .pipe(Effect.flip);
        assert.equal(error.reason, "agent_stopped");
        assert.isTrue(Option.isNone(yield* service.takeBrowserValue({ threadId, turnItemId })));
      }),
    { delivery: "browser", closedFirst: true },
  ),
);

it.effect("nothing a user types is ever written to the secret store", () =>
  withService(({ service, stored }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.deepEqual(valuesOf(stored), []);
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

realTest(it.effect)("a display pipe reports closure only after its writer finishes", () =>
  Effect.gen(function* () {
    if (!SecretPipe.pipesSupportedOn(yield* HostProcess.Platform)) return;
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-display-test-" });
    yield* withService(
      ({ service }) =>
        Effect.gen(function* () {
          const events: string[] = [];
          const pipe = yield* service.openShowPipe({
            threadId,
            requestNamespace: "session",
            requestKey: "display",
            isOpen: Effect.succeed(true),
            onValue: (line) =>
              Effect.sync(() => {
                events.push(Redacted.value(line));
              }),
            onClose: () => events.push("closed"),
          });
          yield* Effect.scoped(
            Effect.gen(function* () {
              const writer = yield* fs.open(pipe, { flag: "w" });
              yield* writer.writeAll(new TextEncoder().encode("042\n"));
              yield* TestClock.adjust("1 second");
              assert.deepEqual(events, ["042"]);
            }),
          );
          yield* TestClock.adjust("1 second");
          assert.deepEqual(events, ["042", "closed"]);
          assert.isFalse(yield* fs.exists(pipe));
        }),
      { directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

realTest(it.effect)("a file request streams its value once through an owner-only pipe", () =>
  Effect.gen(function* () {
    if (!SecretPipe.pipesSupportedOn(yield* HostProcess.Platform)) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
          const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
          const stat = yield* fs.stat(file);
          assert.equal(stat.type, "FIFO");
          assert.equal(stat.mode & 0o777, 0o600);
          assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          // A retried request_secret gets the same pipe while it still waits.
          assert.equal(singleFile(yield* service.saveToFile({ threadId, turnItemId })), file);
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          // The pipe is removed before the read completes.
          assert.isFalse(yield* fs.exists(file));
          assert.deepEqual(valuesOf(stored), []);
          // Read once: neither the pipe nor a ref hands it out again.
          const again = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
          assert.equal(again.reason, "ref_unavailable");
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
        }),
      { delivery: "file", directory },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

realTest(it.effect)(
  "a fields request keeps each value apart and delivers one one-use pipe per field",
  () =>
    Effect.gen(function* () {
      if (!SecretPipe.pipesSupportedOn(yield* HostProcess.Platform)) return;
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* withService(
        ({ service, stored, dispatched }) =>
          Effect.gen(function* () {
            const answer = (values: Record<string, string>) =>
              service.answer({ threadId, turnItemId, answer: { type: "save", values } });
            // An older client answers with one secret; a partial answer is just as wrong.
            for (const wrong of [
              service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
              answer({ email: "qa@acme.dev" }),
              answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
            ]) {
              assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
            }
            assert.deepEqual(valuesOf(stored), []);
            // A failed record removes every field's value, not just the first.
            const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(
              Effect.flip,
            );
            assert.equal(failed.reason, "record_failed");
            assert.deepEqual(valuesOf(stored), []);

            yield* answer({ email: "qa@acme.dev", password: "hunter2" });
            assert.include(dispatched[0] as object, { secretStatus: "saved", delivery: "file" });
            assert.deepEqual((dispatched[0] as { fields?: unknown }).fields, [
              { name: "email", label: "Email" },
              { name: "password", label: "Password" },
            ]);
            assert.notInclude(JSON.stringify(dispatched), "hunter2");
            const saved = yield* service.saveToFile({ threadId, turnItemId });
            assert.isTrue("files" in saved);
            const files = "files" in saved ? saved.files : {};
            assert.deepEqual(Object.keys(files), ["email", "password"]);
            assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
            assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
            assert.deepEqual(valuesOf(stored), []);
          }),
        {
          delivery: "file",
          directory,
          failedRecords: 1,
          fields: [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
          ],
        },
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

realTest(it.effect)("a pasted secret streams once through a pipe, with no card", () =>
  Effect.gen(function* () {
    if (!SecretPipe.pipesSupportedOn(yield* HostProcess.Platform)) return;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "  4829'$(id) 16\t";
    yield* withService(
      ({ service, stored, dispatched }) =>
        Effect.gen(function* () {
          const paste = (requestNamespace: string, requestKey: string, value: string) =>
            service.savePasted({ threadId, requestNamespace, requestKey, value });
          const file = yield* paste("session-a", "key-1", pasted);
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal((yield* fs.stat(file)).type, "FIFO");
          // A retry with the same key gets the same pipe, still serving the first value.
          assert.equal(yield* paste("session-a", "key-1", "other"), file);
          // Another key, or the same key from another provider session, gets its own pipe.
          const other = yield* paste("session-a", "key-2", "x");
          const otherSession = yield* paste("session-b", "key-1", "y");
          assert.notEqual(other, file);
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          assert.equal(yield* fs.readFileString(other), "x");
          assert.equal(yield* fs.readFileString(otherSession), "y");
          assert.isFalse(yield* fs.exists(file));
          // No card and nothing stored: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(valuesOf(stored), []);
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a pasted secret keeps its exact bytes in the tool input", () =>
  Effect.gen(function* () {
    const pasted = "  pa ss\tword\t ";
    const input = yield* decodeSecretInput({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: pasted,
    });
    assert.equal(input.value, pasted);
    const empty = decodeSecretInputExit({
      label: "Staging password",
      reason: "Signs in the QA account.",
      value: "",
    });
    assert.isTrue(Exit.isFailure(empty));
    for (const url of ["https://?state=x", "javascript:alert(1)"]) {
      assert.isTrue(
        Exit.isFailure(decodeSecretInputExit({ label: "Code", reason: "Sign in.", url })),
        url,
      );
    }
  }),
);

it.effect(
  "an old file card on Windows rejects saves with a legacy reason and still accepts declines",
  () =>
    withService(
      ({ service, dispatched }) =>
        Effect.gen(function* () {
          const failure = yield* service
            .answer({ threadId, turnItemId, answer: { type: "save", secret: "4829" } })
            .pipe(Effect.flip);
          assert.equal(failure.reason, "store_failed");
          assert.isEmpty(dispatched);
          yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
          assert.lengthOf(dispatched, 1);
        }),
      { delivery: "file" },
    ).pipe(Effect.provideService(HostProcess.Platform, "win32")),
);

it.effect("plaintext values older versions left on disk are removed at startup", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const legacy = `secret-request-${"a".repeat(32)}`;
    yield* fs.writeFileString(path.join(directory, `${legacy}.bin`), "{}");
    yield* fs.makeDirectory(path.join(directory, "files"));
    yield* fs.writeFileString(path.join(directory, "files", "b".repeat(32)), "old_token");
    yield* withService(
      ({ stored }) =>
        Effect.sync(() => {
          assert.isFalse(stored.has(legacy));
          assert.isTrue(stored.has("secret-request-salt"));
        }),
      { directory, preStored: { [legacy]: '{"value":"old_token"}' } },
    );
    assert.deepEqual(yield* fs.readDirectory(path.join(directory, "files")), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
