import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

describe("TanStack Source definition", () => {
  it("reads pull requests and commits only on its own host", () => {
    expect(
      definition.parseCommitUrl?.(
        new URL(
          "https://source.tanstack.com/@TanStack/router/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51",
        ),
      ),
    ).toMatchObject({ repository: "tanstack/router" });
    for (const url of [
      "https://github.com/TanStack/router/pull/1",
      "https://source.tanstack.com.evil.test/@TanStack/router/pull/1",
      "https://source.tanstack.com/@TanStack/router/pull/0",
    ])
      expect(parsePullRequestUrl(url), url).toBeNull();
    // Some clients send the owner's `@` percent-encoded.
    expect(
      definition.parseIssueUrl?.(new URL("https://source.tanstack.com/%40TanStack/ai/issues/12")),
    ).toEqual({ host: "source.tanstack.com", scope: "tanstack/ai", key: "12" });
  });

  it.each(["tanstack/router", "@tanstack/router", "%40tanstack/router"])(
    "keys %s as the API's owner/name",
    (repository) => {
      expect(definition.canonicalRepositoryKey?.(`source.tanstack.com/${repository}`)).toBe(
        "source.tanstack.com/tanstack/router",
      );
      expect(definition.canonicalRepositoryKey?.(`github.com/${repository}`)).toBeNull();
    },
  );
});
