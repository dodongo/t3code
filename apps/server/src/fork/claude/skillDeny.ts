import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { SkillName, type ClaudeSettings } from "@t3tools/contracts/settings";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ClaudeSkillDenyRefusalError } from "@t3tools/provider-core/server/failure";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeLaunchArgDirectories } from "../../provider/Drivers/ClaudeSkills.ts";

export interface ClaudeSkillDenyPolicy {
  readonly names: readonly string[];
  readonly readRules: readonly string[];
}

export const resolveClaudeSkillDeny = Effect.fn("resolveClaudeSkillDeny")(function* (
  names: readonly string[],
  cwd: string | null,
  input: {
    readonly settings: ClaudeSettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly attachmentsDir: string;
    readonly homePath: string;
    readonly hostPlatform: NodeJS.Platform;
  },
) {
  if (names.length === 0) return undefined;
  const { path, fileSystem, homePath, hostPlatform, attachmentsDir } = input;
  const isSkillName = Schema.is(SkillName);
  const refuse = (skillName: string, source: ClaudeSkillDenyRefusalError["source"]) =>
    new ClaudeSkillDenyRefusalError({ skillName, source });
  for (const name of names) {
    if (!isSkillName(name)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: ProviderDriverKind.make("claudeAgent"),
        detail: "The Claude skill deny list has an invalid skill name",
      });
    }
    if (/^mcp__.+__.+$/.test(name)) return yield* refuse(name, "MCP");
    if (name.includes(":")) return yield* refuse(name, "plugin or MCP namespace");
  }
  const workingDirectory = path.resolve(cwd ?? ".");
  const configDirectory = input.environment.CLAUDE_CONFIG_DIR?.trim();
  const resolvedHome =
    configDirectory && input.settings.homePath.trim() === ""
      ? path.resolve(workingDirectory, configDirectory)
      : homePath;
  const managedDirectory =
    hostPlatform === "darwin"
      ? "/Library/Application Support/ClaudeCode"
      : hostPlatform === "win32"
        ? path.join(input.environment.ProgramFiles ?? "C:/Program Files", "ClaudeCode")
        : "/etc/claude-code";
  const roots = new Set([resolvedHome, path.join(managedDirectory, ".claude")]);
  const checkoutRoot = yield* claudeLocalSettingsDirectory(workingDirectory).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  roots.add(path.join(checkoutRoot, ".claude"));
  for (const start of [
    workingDirectory,
    attachmentsDir,
    ...claudeLaunchArgDirectories(input.settings.launchArgs),
  ]) {
    for (
      let directory = path.resolve(workingDirectory, start);
      ;
      directory = path.dirname(directory)
    ) {
      roots.add(path.join(directory, ".claude"));
      if (
        path.dirname(directory) === directory ||
        (yield* fileSystem.exists(path.join(directory, ".git")))
      )
        break;
    }
  }
  const readRules = new Set<string>();
  for (const name of names) {
    for (const root of roots) {
      const directory = path.join(root, "skills", name);
      const legacyCommand = path.join(root, "commands", `${name}.md`);
      for (const candidate of [path.join(directory, "SKILL.md"), legacyCommand]) {
        if (!(yield* fileSystem.exists(candidate))) continue;
        const isDirectorySkill = candidate !== legacyCommand;
        if (
          isDirectorySkill &&
          (yield* fileSystem.exists(path.join(directory, ".claude-plugin", "plugin.json")))
        ) {
          return yield* refuse(name, "skill-directory plugin");
        }
        const deniedPath = isDirectorySkill ? directory : candidate;
        const canonicalPath = yield* fileSystem.realPath(deniedPath);
        const canonicalFile = yield* fileSystem.realPath(candidate);
        for (const absolute of [deniedPath, canonicalPath, canonicalFile]) {
          const normalized =
            hostPlatform === "win32"
              ? absolute
                  .replaceAll("\\", "/")
                  .replace(/^([a-zA-Z]):/, (_drive, letter: string) => `/${letter.toLowerCase()}`)
              : absolute;
          if (!normalized.startsWith("/") || /[\\*?()[\]{}]/.test(normalized)) {
            return yield* refuse(name, "unsupported permission path");
          }
          const suffix = isDirectorySkill && absolute !== canonicalFile ? "/**" : "";
          readRules.add(`Read(/${normalized}${suffix})`);
        }
      }
    }
    readRules.add(`Read(.claude/skills/${name}/**)`);
    readRules.add(`Read(.claude/commands/${name}.md)`);
  }
  return { names, readRules: [...readRules] } satisfies ClaudeSkillDenyPolicy;
});

export function applyClaudeSkillDeny(
  skillDeny: ClaudeSkillDenyPolicy | undefined,
  effectiveQuerySettings: ClaudeSdkSettings | string | undefined,
  configuredDisallowedTools: readonly string[] | undefined,
) {
  const skillRules = skillDeny?.names.map((name) => `Skill(${name})`) ?? [];
  const denyRules = [...skillRules, ...(skillDeny?.readRules ?? [])];
  const disallowedTools = [...(configuredDisallowedTools ?? []), ...denyRules];
  const flagSettings =
    typeof effectiveQuerySettings === "object" ? effectiveQuerySettings : undefined;
  const enforcedSettings =
    skillDeny === undefined
      ? effectiveQuerySettings
      : {
          ...flagSettings,
          skillOverrides: {
            ...flagSettings?.skillOverrides,
            ...Object.fromEntries(skillDeny.names.map((name) => [name, "off" as const])),
          },
          permissions: {
            ...flagSettings?.permissions,
            deny: [...new Set([...(flagSettings?.permissions?.deny ?? []), ...denyRules])],
          },
          // MCP servers inherit Claude's environment, so skill servers that read this policy
          // hide the skills Claude Code itself does not load.
          env: {
            ...flagSettings?.env,
            T3_PI_SKILL_POLICY: JSON.stringify({
              deniedNames: skillDeny.names,
              deniedRoots: [],
              deniedFiles: [],
            }),
          },
        };
  return { disallowedTools, enforcedSettings };
}

export const verifyClaudeSkillDenials = Effect.fn("verifyClaudeSkillDenials")(function* <E>(
  deniedSkills: readonly string[] | undefined,
  supportedCommands: () => Promise<
    ReadonlyArray<{ readonly name: string; readonly aliases?: readonly string[] }>
  >,
  timeout: Duration.Input,
  toError: (cause: unknown) => E,
) {
  if (deniedSkills?.length) {
    const commands = yield* Effect.tryPromise({
      try: supportedCommands,
      catch: (cause) => toError(cause),
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            toError(new Error(`Claude did not verify skill denials: ${deniedSkills.join(", ")}.`)),
          ),
      }),
    );
    const denied = new Set(deniedSkills);
    const visible = commands.find(
      (command) => denied.has(command.name) || command.aliases?.some((alias) => denied.has(alias)),
    );
    if (visible !== undefined) {
      return yield* Effect.fail(
        toError(new Error(`Claude still advertises a denied skill as /${visible.name}.`)),
      );
    }
  }
});
