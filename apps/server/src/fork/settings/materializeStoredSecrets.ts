import { type ServerSettings, ServerSettingsError } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { materializeMcpServerSecrets, mcpServerSecretNames } from "../../mcpServerSecrets.ts";
import { mapSettingsSecrets, type SettingsSecret } from "../../settingsSecrets.ts";

const textDecoder = new TextDecoder();

/** Settings with each secret the server saved for them read back from its secret store. */
export const materializeStoredSecrets = Effect.fn("serverSettings.materializeStoredSecrets")(
  function* (
    settingsPath: string,
    settings: ServerSettings,
  ): Effect.fn.Return<ServerSettings, ServerSettingsError, ServerSecretStore.ServerSecretStore> {
    const secretStore = yield* ServerSecretStore.ServerSecretStore;
    const storedSecrets = new Map<string, string>();
    const pending = new Map<string, SettingsSecret>();
    mapSettingsSecrets(settings, (secret) => {
      if (secret.sensitive && secret.redacted) pending.set(secret.secretName, secret);
      return secret;
    });
    for (const secret of pending.values()) {
      const value = yield* secretStore.get(secret.secretName).pipe(
        Effect.mapError(
          (cause) =>
            new ServerSettingsError({
              settingsPath,
              operation: "read-secret",
              providerInstanceId: secret.providerInstanceId,
              environmentVariable: secret.environmentVariable,
              cause,
            }),
        ),
      );
      storedSecrets.set(
        secret.secretName,
        Option.isSome(value) ? textDecoder.decode(value.value) : "",
      );
    }
    const mcpSecrets = new Map<string, string>();
    for (const secretName of mcpServerSecretNames(settings)) {
      const value = yield* secretStore
        .get(secretName)
        .pipe(
          Effect.mapError(
            (cause) => new ServerSettingsError({ settingsPath, operation: "read-secret", cause }),
          ),
        );
      if (Option.isSome(value)) mcpSecrets.set(secretName, textDecoder.decode(value.value));
    }
    return materializeMcpServerSecrets(
      mapSettingsSecrets(settings, (secret) => ({
        value:
          secret.sensitive && secret.redacted
            ? (storedSecrets.get(secret.secretName) ?? "")
            : secret.value,
        redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
      })),
      mcpSecrets,
    );
  },
);
