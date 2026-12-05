import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DeviceSecrets } from "./DeviceSecrets.ts";
import { SecretReference, type SettingsSecretValue } from "./secretValue.ts";

const isSecretReference = Schema.is(SecretReference);
interface TestResolver {
  read: (
    references: ReadonlyArray<SecretReference>,
  ) => Effect.Effect<ReadonlyArray<string | undefined>>;
  label: (provider: SecretReference["provider"]) => Effect.Effect<string>;
  invalidate: () => Effect.Effect<void>;
}
class SettingsSecretUnresolvedError extends Schema.TaggedError<SettingsSecretUnresolvedError>()(
  "SettingsSecretUnresolvedError",
  { provider: Schema.String },
) {
  override get message(): string {
    return `Could not read the credential from the secret provider "${this.provider}". Unlock or fix it in Settings, then try again.`;
  }
}

const requireSettingsSecret = Effect.fn("SettingsSecrets.require")(function* (
  resolver: TestResolver,
  value: SettingsSecretValue,
) {
  if (!isSecretReference(value)) return value;
  const [secret] = yield* resolver.read([value]);
  if (secret === undefined || secret.trim() === "") {
    return yield* new SettingsSecretUnresolvedError({
      provider: yield* resolver.label(value.provider),
    });
  }
  return secret;
});

export const layerTestSecrets = (resolver: TestResolver) =>
  Layer.succeed(DeviceSecrets, {
    require: Effect.fn("DeviceSecrets.require")((value) => requireSettingsSecret(resolver, value)),
  });
