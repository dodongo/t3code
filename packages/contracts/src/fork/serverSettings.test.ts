import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";
import {
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  ServerSettingsPatch,
} from "../settings.ts";

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);

describe("agentConfigRevision", () => {
  it("stays absent in settings and patches when unset", () => {
    expect(encodeServerSettings(decodeServerSettings({}))).not.toHaveProperty(
      "agentConfigRevision",
    );
    expect(encodeServerSettingsPatch(decodeServerSettingsPatch({}))).not.toHaveProperty(
      "agentConfigRevision",
    );
  });

  it("trims and round-trips a revision in settings and patches", () => {
    const agentConfigRevision = "a".repeat(200);
    const input = { agentConfigRevision: ` ${agentConfigRevision} ` };
    expect(encodeServerSettings(decodeServerSettings(input)).agentConfigRevision).toBe(
      agentConfigRevision,
    );
    expect(encodeServerSettingsPatch(decodeServerSettingsPatch(input))).toEqual({
      agentConfigRevision,
    });
  });

  it.each(["", "  ", "a".repeat(201), null, 42])("rejects invalid revision %s", (revision) => {
    const input = { agentConfigRevision: revision };
    expect(() => decodeServerSettings(input)).toThrow();
    expect(() => decodeServerSettingsPatch(input)).toThrow();
  });
});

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
          environment: { PI_SUBAGENT_PROFILE: "reviewer", GIT_REPO_DELEGATE: "1" },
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

  it("rejects non-boolean profile flags, invalid environments and unknown profile fields", () => {
    for (const fields of [
      { persistent: "true" },
      { persistent: null },
      { inheritContext: "true" },
      { inheritContext: null },
      { persist: true },
      { environment: { "NOT-A-NAME": "1" } },
      { environment: { GIT_REPO_DELEGATE: 1 } },
      { environment: { T3CODE_THREAD_ID: "other-thread" } },
      { environment: { T3_ACP_MCP_AUTHORIZATION: "Bearer stale" } },
      {
        environment: Object.fromEntries(
          Array.from({ length: 65 }, (_, index) => [`VARIABLE_${index}`, "1"]),
        ),
      },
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
      delegation: { profiles: {}, providerByVendor: {} },
      usageBudgetCommand: [],
    });
    expect(decodeServerSettingsPatch({})).toEqual({});
  });

  it("drops a leftover idle check from settings and patches", () => {
    const input = {
      delegation: { providerByVendor: {}, profiles: {}, idleCheck: { firstDelaySeconds: 2 } },
    };
    expect(decodeServerSettings(input).delegation).not.toHaveProperty("idleCheck");
    expect(decodeServerSettingsPatch(input).delegation).not.toHaveProperty("idleCheck");
  });

  it("restricts preflight commands to provider managers and rejects empty targets and commands", () => {
    const command = ["check", "--quiet"];
    const targets = [{ providerInstanceId: "pi", modelPrefix: "remote/" }];
    for (const delegationPreflight of [{ command, targets }, null]) {
      const input = { delegationPreflight };
      const patch = decodeServerSettingsPatch(input);
      expect(requiredScopesForServerSettingsPatch(patch)).toEqual(["providers:manage"]);
      expect(encodeServerSettingsPatch(patch)).toEqual(input);
      expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    }
    for (const delegationPreflight of [
      { command: [], targets },
      { command, targets: [] },
    ]) {
      expect(() => decodeServerSettingsPatch({ delegationPreflight })).toThrow();
      expect(() => decodeServerSettings({ delegationPreflight })).toThrow();
    }
  });

  it("round-trips usage budget settings and patches", () => {
    const fields = {
      usageBudgetCommand: ["budget", "--json"],
    };
    expect(encodeServerSettings(decodeServerSettings(fields))).toMatchObject(fields);
    expect(encodeServerSettingsPatch(decodeServerSettingsPatch(fields))).toEqual(fields);
    const invalid = { usageBudgetCommand: [""] };
    expect(() => decodeServerSettings(invalid)).toThrow();
    expect(() => decodeServerSettingsPatch(invalid)).toThrow();
  });
});
