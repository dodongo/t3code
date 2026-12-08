import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettings, ServerSettingsPatch } from "../settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);

describe("delegation profiles", () => {
  const profile = { model: "openai:review-model", deniedSkills: [], checkout: "shared" };

  it("round-trips optional profile fields in settings and patches", () => {
    const delegation = {
      providerByVendor: { openai: "pi" },
      profiles: {
        worker: profile,
        reviewer: {
          ...profile,
          providerInstanceId: "pi-reviewer",
          persistent: true,
          inheritContext: true,
        },
        transient: { ...profile, persistent: false, inheritContext: false },
      },
    };
    expect(encodeServerSettings(decodeServerSettings({ delegation })).delegation).toEqual(
      delegation,
    );
    expect(encodeServerSettingsPatch(decodeServerSettingsPatch({ delegation }))).toEqual({
      delegation,
    });
  });

  it("keeps main profiles that name configured profiles", () => {
    const delegation = {
      providerByVendor: {},
      profiles: { advisor: profile, reviewer: profile },
      mainProfiles: ["advisor", "reviewer"],
    };
    expect(decodeServerSettings({ delegation }).delegation).toEqual(delegation);
    for (const mainProfiles of [[], ["advisor", "advisor"], ["worker"]]) {
      const input = { delegation: { ...delegation, mainProfiles } };
      expect(() => decodeServerSettings(input)).toThrow();
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });

  it("rejects non-boolean profile flags and unknown profile fields", () => {
    for (const fields of [
      { persistent: "true" },
      { persistent: null },
      { inheritContext: "true" },
      { inheritContext: null },
      { persist: true },
    ]) {
      const input = {
        delegation: { providerByVendor: {}, profiles: { advisor: { ...profile, ...fields } } },
      };
      expect(() => decodeServerSettings(input)).toThrow();
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });

  it.each(["", "not an instance ID", "a".repeat(65), null])(
    "rejects an invalid provider instance ID (%s)",
    (providerInstanceId) => {
      const input = {
        delegation: {
          providerByVendor: {},
          profiles: { reviewer: { ...profile, providerInstanceId } },
        },
      };
      expect(() => decodeServerSettings(input)).toThrow();
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    },
  );
});

describe("fork server settings", () => {
  it("decodes defaults without adding them to a patch", () => {
    expect(decodeServerSettings({})).toMatchObject({
      voice: { mode: "off", threadId: null, setAt: "" },
      delegation: { profiles: {}, providerByVendor: {} },
      usageBudgetCommand: [],
    });
    expect(decodeServerSettingsPatch({})).toEqual({});
  });

  it("round-trips each optional idle check field in settings and patches", () => {
    const base = { providerByVendor: {}, profiles: {} };
    for (const idleCheck of [
      { firstDelaySeconds: 2 },
      { maxGapSeconds: 20 },
      { instructionText: "Check the build.\n" },
    ]) {
      const input = { delegation: { ...base, idleCheck } };
      expect(decodeServerSettings(input).delegation.idleCheck).toEqual(idleCheck);
      expect(encodeServerSettingsPatch(decodeServerSettingsPatch(input))).toEqual(input);
    }
  });

  it("rejects invalid idle delays and instruction text", () => {
    for (const idleCheck of [
      ...[0, -1, 1.5].flatMap((seconds) => [
        { firstDelaySeconds: seconds },
        { maxGapSeconds: seconds },
      ]),
      ...["", " \n", "x".repeat(3501)].map((instructionText) => ({ instructionText })),
    ]) {
      const input = { delegation: { providerByVendor: {}, profiles: {}, idleCheck } };
      expect(() => decodeServerSettings(input)).toThrow(Schema.SchemaError);
      expect(() => decodeServerSettingsPatch(input)).toThrow(Schema.SchemaError);
    }
  });

  it("round-trips voice and usage budget settings and patches", () => {
    const fields = {
      voice: { mode: "oneWay", threadId: "thread:voice", setAt: "2026-10-01T00:00:00.000Z" },
      usageBudgetCommand: ["budget", "--json"],
    };
    expect(encodeServerSettings(decodeServerSettings(fields))).toMatchObject(fields);
    expect(encodeServerSettingsPatch(decodeServerSettingsPatch(fields))).toEqual(fields);
    for (const invalid of [
      { voice: { ...fields.voice, mode: "auto" } },
      { usageBudgetCommand: [""] },
    ]) {
      expect(() => decodeServerSettings(invalid)).toThrow();
      expect(() => decodeServerSettingsPatch(invalid)).toThrow();
    }
  });
});
