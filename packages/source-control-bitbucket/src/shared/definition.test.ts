import {
  makeSourceControlDefinitionRegistry,
  recognizeRemoteWith,
} from "@t3tools/source-control-core/shared/definition";

import { describe, expect, it } from "vite-plus/test";

import { definition } from "./definition.ts";

const parse = (url: string) => definition.parseChangeRequestUrl(new URL(url));

describe("Bitbucket change request URLs", () => {
  it("reads a pull request on Bitbucket hosts", () => {
    expect(
      definition.isChangeRequestReference(
        "https://bitbucket.org/workspace/repo/pull-requests/5/diff",
      ),
    ).toBe(true);
    expect(parse("https://bitbucket.org/workspace/repo/pull-requests/5/diff")).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      number: 5,
      repositoryUrl: "https://bitbucket.org/workspace/repo",
    });
    expect(parse("https://code.bitbucket.example.test/team/repo/pull-requests/6")).toMatchObject({
      host: "code.bitbucket.example.test",
      number: 6,
    });
  });
});

it("matches Server links with SSH and HTTPS clone identities", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);
  const host = "bitbucket.example.test";
  const url = `https://${host}/projects/TEAM/repos/widgets/pull-requests/17`;
  const link = parse(`${url}/overview`)!;
  expect(link).toMatchObject({ host, repository: "team/widgets", number: 17 });
  expect(definition.changeRequestUrl(link)).toBe(url);
  for (const remoteUrl of [
    `ssh://${host}/team/widgets.git`,
    `https://${host}/scm/team/widgets.git`,
  ]) {
    const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
    expect(canonicalKey).toBe(`${host}/team/widgets`);
    expect(
      definition.isChangeRequestInRepository(
        {
          canonicalKey,
          displayName: remoteUrl.startsWith("https:") ? "scm/team/widgets" : "team/widgets",
          locator: { source: "git-remote", remoteName: "origin", remoteUrl },
        },
        link,
      ),
    ).toBe(true);
  }
  for (const origin of [
    `http://${host}`,
    `https://${host}:8443`,
    `https://name@${host}`,
    "https://bitbucket.org",
  ]) {
    expect(parse(`${origin}/projects/TEAM/repos/widgets/pull-requests/17`)).toBeNull();
  }
});

it("matches personal Server projects to HTTPS clones without uppercasing user slugs", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);
  const host = "bitbucket.example.test";
  const remoteUrl = `https://${host}/scm/~reader.one/widgets.git`;
  const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
  expect(canonicalKey).toBe(`${host}/~reader.one/widgets`);
  const url = `https://${host}/users/Reader.One/repos/widgets/pull-requests/17`;
  const link = parse(url)!;
  expect(parse(url.replace("/users/", "/projects/~"))).toEqual(link);
  expect(parse(url.replace("Reader.One", "~Reader.One"))).toBeNull();
  expect(link).toMatchObject({ host, repository: "~Reader.One/widgets", number: 17 });
  expect(definition.changeRequestUrl(link)).toBe(url);
  expect(
    definition.isChangeRequestInRepository(
      {
        canonicalKey,
        displayName: "scm/~reader.one/widgets",
        locator: { source: "git-remote", remoteName: "origin", remoteUrl },
      },
      link,
    ),
  ).toBe(true);
});

describe("Bitbucket commit URLs", () => {
  const sha = "a".repeat(40);
  const parseCommit = (url: string) => definition.parseCommitUrl(new URL(url));

  it("reads pull request commit URLs and rejects ranges or non-Bitbucket hosts", () => {
    expect(
      parseCommit(`https://bitbucket.org/Workspace/Repo/pull-requests/5/commits/${sha}`),
    ).toEqual({
      host: "bitbucket.org",
      repository: "workspace/repo",
      sha,
    });
    for (const url of [
      `https://bitbucket.org/workspace/repo/pull-requests/5/commits/${sha}..${sha}`,
      `https://bitbucket.org/workspace/repo/pull-requests/5/commits`,
      `https://example.test/workspace/repo/pull-requests/5/commits/${sha}`,
    ]) {
      expect(parseCommit(url), url).toBeNull();
    }
  });
});

describe("Bitbucket remotes", () => {
  const recognize = (url: string) => recognizeRemoteWith(definition, url);

  it("recognises bitbucket.org and hosts with a bitbucket label", () => {
    expect(recognize("git@bitbucket.org:workspace/repo.git")).toEqual({
      kind: "bitbucket",
      name: "Bitbucket",
      baseUrl: "https://bitbucket.org",
    });
    expect(recognize("https://bitbucket.example.com/workspace/repo.git")?.name).toBe(
      "Bitbucket Self-Hosted",
    );
    expect(recognize("https://notbitbucket.example.com/workspace/repo.git")).toBeNull();
  });

  it.each(["git@ssh.bitbucket.org:workspace/repo.git"])(
    "recognises Bitbucket Cloud's SSH host in %s",
    (url) => {
      expect(recognize(url)).toEqual({
        kind: "bitbucket",
        name: "Bitbucket",
        baseUrl: "https://bitbucket.org",
      });
    },
  );
});

describe("Bitbucket repository keys", () => {
  const registry = makeSourceControlDefinitionRegistry([definition]);

  it.each(["git@bitbucket.org:Workspace/Repo.git", "git@ssh.bitbucket.org:Workspace/Repo.git"])(
    "names %s on bitbucket.org, where its pull requests live",
    (remoteUrl) => {
      const canonicalKey = registry.repositoryKeyFromRemote(remoteUrl);
      expect(canonicalKey).toBe("bitbucket.org/workspace/repo");
      const link = parse("https://bitbucket.org/workspace/repo/pull-requests/5")!;
      expect(
        definition.isChangeRequestInRepository(
          {
            canonicalKey,
            displayName: "workspace/repo",
            locator: { source: "git-remote", remoteName: "origin", remoteUrl },
          },
          link,
        ),
      ).toBe(true);
    },
  );
});
