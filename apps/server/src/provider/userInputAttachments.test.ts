// oxlint-disable effecttsgo/node-builtin-import -- builds archive fixtures with zlib on disk and writes a child preload probe
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { realTest } from "../../testkit/realTest.ts";
import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";

import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";
import { appendUserInputAttachmentPaths } from "./userInputAttachments.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";

const layer = Layer.merge(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-answer-paths-" }),
  DocumentText.layer,
).pipe(Layer.provideMerge(NodeServices.layer));
const attachment = {
  type: "file" as const,
  id: "thread-1-00000000-0000-4000-8000-0000000000aa-txt",
  name: 'spec "final".txt',
  mimeType: "text/plain",
  sizeBytes: 4,
};
describe("question answer paths", () => {
  realTest(it.effect)("caps the extraction child heap despite NODE_OPTIONS", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "heap.docx");
      NodeFS.writeFileSync(path, docxFixture(docxParagraph("hello")));
      const preload = NodePath.join(config.attachmentsDir, "heap-probe.cjs");
      NodeFS.writeFileSync(
        preload,
        'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit), () => process.exit(0));',
      );
      const extracted = yield* Effect.gen(function* () {
        return yield* (yield* DocumentText.DocumentText).ensure(path);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Environment, {
          ...process.env,
          NODE_OPTIONS: `--max-old-space-size=1024 --require ${JSON.stringify(preload)}`,
        }),
      );
      expect(extracted).toBe(extractedTextPath(path));
      const heapLimit = Number(NodeFS.readFileSync(extractedTextPath(path), "utf8"));
      expect(heapLimit).toBeGreaterThan(192 * 1024 * 1024);
      // Newer V8 versions reserve up to 192 MiB for the young generation as well.
      expect(heapLimit).toBeLessThanOrEqual(384 * 1024 * 1024);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["ipynb", "rtf", "epub", "odt", "ods", "odp"])(
    "hands %s files to the agent at their original paths",
    (extension) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const file = {
          ...attachment,
          id: attachment.id.replace(/txt$/, extension),
          name: "attachment." + extension,
        };
        const path = NodePath.join(config.attachmentsDir, file.id + "." + extension);
        const content = Buffer.from([0, 1, 2, 255]);
        NodeFS.writeFileSync(path, content);
        const answers = yield* appendUserInputAttachmentPaths({
          answers: {},
          attachmentsDir: config.attachmentsDir,
          attachmentsByQuestionId: { q: [file] },
        });
        expect(answers.q).toBe(
          "Attached file " + JSON.stringify(file.name) + ": " + JSON.stringify(path),
        );
        expect(NodeFS.readFileSync(path)).toEqual(content);
      }).pipe(Effect.provide(layer)),
  );
  it.effect("keeps selected values intact and appends an actual readable server path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, `${attachment.id}.txt`);
      NodeFS.writeFileSync(path, "spec");
      const original = { q: ["First", "Second"], other: "No file" };
      const answers = yield* appendUserInputAttachmentPaths({
        answers: original,
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [attachment] },
      });
      expect(answers.q).toEqual([
        "First",
        "Second",
        `Attached file "spec \\"final\\".txt": ${JSON.stringify(path)}`,
      ]);
      expect(answers.other).toBe("No file");
      expect(original.q).toEqual(["First", "Second"]);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("spec");
      const specialKey = yield* appendUserInputAttachmentPaths({
        answers: {},
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { ["__proto__"]: [attachment] },
      });
      expect(Object.keys(specialKey)).toEqual(["__proto__"]);
      expect(specialKey["__proto__"]).toContain(JSON.stringify(path));
    }).pipe(Effect.provide(layer)),
  );
  it.effect("extracts supported documents and appends both original and extracted paths", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = {
        ...attachment,
        id: attachment.id.replace(/txt$/, "docx"),
        name: "survey.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
      const path = NodePath.join(config.attachmentsDir, `${file.id}.docx`);
      NodeFS.writeFileSync(path, docxFixture(docxParagraph("Vessel: Larkspur")));
      const answers = yield* appendUserInputAttachmentPaths({
        answers: { q: "Read this" },
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [file] },
      });
      expect(answers.q).toContain(JSON.stringify(path));
      const sidecar = extractedTextPath(path);
      expect(answers.q).toContain(`text extracted to: ${JSON.stringify(sidecar)}`);
      expect(NodeFS.readFileSync(sidecar, "utf8")).toContain("Vessel: Larkspur");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "preserves corrupt documents, PDFs and unknown binaries without an extracted path",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        for (const extension of ["docx", "ipynb", "zip", "pdf"]) {
          const file = {
            ...attachment,
            id: attachment.id.replace(/txt$/, extension),
            name: `broken.${extension}`,
          };
          const path = NodePath.join(config.attachmentsDir, `${file.id}.${extension}`);
          NodeFS.writeFileSync(path, "invalid document");
          const answers = yield* appendUserInputAttachmentPaths({
            answers: {},
            attachmentsDir: config.attachmentsDir,
            attachmentsByQuestionId: { q: [file] },
          });
          expect(answers.q).toContain(JSON.stringify(path));
          expect(answers.q).not.toContain("text extracted");
          expect(NodeFS.existsSync(extractedTextPath(path))).toBe(false);
          expect(NodeFS.readFileSync(path, "utf8")).toBe("invalid document");
        }
      }).pipe(Effect.provide(layer)),
  );
});
