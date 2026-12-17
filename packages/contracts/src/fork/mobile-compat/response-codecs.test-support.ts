import * as Schema from "effect/Schema";
import pinned from "./pinned/response-codecs.json" with { type: "json" };
import wire from "./pinned/wire.json" with { type: "json" };

if (pinned.release.commit !== wire.release.commit || pinned.release.tag !== wire.release.tag) {
  throw new Error("Pinned mobile response codecs and wire shape must come from the same release");
}

const source = pinned.source.replace(
  /\bfrom "(effect(?:\/[^"]+)?)"/g,
  (_match, specifier: string) => `from ${JSON.stringify(import.meta.resolve(specifier))}`,
);
const url = `data:text/javascript,${encodeURIComponent(source)}`;
const codecs: {
  readonly detail: Schema.Codec<unknown>;
  readonly history: Schema.Codec<unknown>;
  readonly snapshot: Schema.Codec<unknown>;
  readonly stream: Schema.Codec<unknown>;
} = await import(/* @vite-ignore */ url);

export const decodeMobileDetail = Schema.decodeUnknownSync(codecs.detail);
export const decodeMobileHistory = Schema.decodeUnknownSync(codecs.history);
export const decodeMobileStreamItem = Schema.decodeUnknownSync(codecs.stream);
export const decodeMobileSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(codecs.snapshot),
);
