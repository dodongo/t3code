// oxlint-disable effecttsgo/node-builtin-import -- the fake answers git process calls from the files the test writes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as Diff from "diff";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

type Entry = { mode: "100644" | "160000"; oid: string };
type Tree = Map<string, Entry>;
type Commit = { oid: string; tree: string; parents: string[]; msg: string; time: number };
type Repo = {
  commonDir: string;
  blobs: Map<string, string>;
  trees: Map<string, Tree>;
  commits: Map<string, Commit>;
  refs: Map<string, string>;
  wts: Wt[];
};
type Wt = {
  dir: string;
  gitDir: string;
  repo: Repo;
  branch: string | null;
  detached: string | null;
  reflog: string[];
};
type Res = { code: number; stdout: string; stderr?: string };

const SHA1_BYTES = 20;
const ZERO = "0".repeat(SHA1_BYTES * 2);
const CFGS = new Set(
  "core.fsmonitor=false core.fsync=objects,reference core.fsyncMethod=batch core.fsyncMethod=fsync core.hooksPath=/dev/null core.ignorestat=false core.safecrlf=false core.splitIndex=false diff.relative=false diff.suppressBlankEmpty=false log.showSignature=false sparse.expectFilesOutsideOfPatterns=false splitIndex.sharedIndexExpire=never".split(
    " ",
  ),
);
const DIFF_BASE = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--ignore-submodules=none",
  "--submodule=short",
];
const sha1 = (s: string) => NodeCrypto.createHash("sha1").update(s).digest("hex");
const real = (p: string) =>
  NodeFS.existsSync(p) ? NodeFS.realpathSync.native(p) : NodePath.resolve(p);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const lit = (f: string, p: string) => f === p || f.startsWith(`${p}/`);
const ok = (stdout = ""): Res => ({ code: 0, stdout });
const err = (code: number, stderr = ""): Res => ({ code, stdout: "", stderr });
const rng = (s: number, n: number) => (n === 0 ? "0,0" : n === 1 ? `${s}` : `${s},${n}`);

function patchText(a: string, b: string) {
  const { hunks } = Diff.structuredPatch("", "", a, b, "", "", { context: 3 });
  let added = 0;
  let removed = 0;
  const text = hunks
    .map((h) => {
      for (const l of h.lines) {
        if (l[0] === "+") added++;
        else if (l[0] === "-") removed++;
      }
      return `@@ -${rng(h.oldStart, h.oldLines)} +${rng(h.newStart, h.newLines)} @@\n${h.lines.join("\n")}\n`;
    })
    .join("");
  return { added, removed, text };
}

function parseSpecs(specs: ReadonlyArray<string>, fail: () => never) {
  const ex: string[] = [];
  const inc: string[] = [];
  for (const s of specs) {
    if (s.startsWith(":(exclude,top,literal)")) ex.push(s.slice(22));
    else if (s.startsWith(":(exclude,literal)")) ex.push(s.slice(18));
    else if (
      s === ":(top)" ||
      s === ":(top,glob)**/.gitattributes" ||
      s.startsWith(":(top,literal)")
    )
      inc.push(s);
    else fail();
  }
  const all = inc.length === 0 || inc.includes(":(top)");
  return (f: string) =>
    !ex.some((p) => lit(f, p)) &&
    (all ||
      inc.some((s) =>
        s[6] === "g"
          ? f === ".gitattributes" || f.endsWith("/.gitattributes")
          : lit(f, s.slice(14)),
      ));
}

export function createFakeGit() {
  let clock = 1_700_000_000;
  const wts = new Map<string, Wt>();
  const wtAt = (cwd: string): Wt => {
    for (let cur = real(cwd); ; cur = NodePath.dirname(cur)) {
      if (wts.has(cur)) return wts.get(cur)!;
      if (NodePath.dirname(cur) === cur) throw new Error(`No fake git repo for cwd: ${cwd}`);
    }
  };
  const headOid = (wt: Wt) =>
    wt.branch ? wt.repo.refs.get(`refs/heads/${wt.branch}`) : (wt.detached ?? undefined);
  const writeHead = (wt: Wt) => {
    NodeFS.mkdirSync(wt.gitDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(wt.gitDir, "HEAD"),
      wt.branch ? `ref: refs/heads/${wt.branch}\n` : `${wt.detached ?? ""}\n`,
    );
  };
  const readIdx = (f: string): Tree =>
    NodeFS.existsSync(f)
      ? new Map(
          JSON.parse(NodeFS.readFileSync(f).subarray(0, -SHA1_BYTES).toString("utf8") || "[]"),
        )
      : new Map();
  const writeIdx = (f: string, tree: Tree) => {
    NodeFS.mkdirSync(NodePath.dirname(f), { recursive: true });
    const entries = JSON.stringify([...tree.entries()].sort(([a], [b]) => cmp(a, b)));
    NodeFS.writeFileSync(
      f,
      Buffer.concat([Buffer.from(entries), Buffer.from(sha1(entries), "hex")]),
    );
  };
  const saveTree = (repo: Repo, tree: Tree) => {
    const sorted = [...tree.entries()].sort(([a], [b]) => cmp(a, b));
    const oid = sha1(`tree\0${sorted.map(([p, e]) => `${e.mode} ${e.oid} ${p}`).join("\n")}`);
    repo.trees.set(oid, new Map(sorted));
    return oid;
  };
  const saveCommit = (repo: Repo, tree: string, parents: string[], msg: string) => {
    const time = ++clock;
    const oid = sha1(`commit\0${JSON.stringify({ tree, parents, msg, time })}`);
    const c: Commit = { oid, tree, parents, msg, time };
    repo.commits.set(oid, c);
    return c;
  };
  const rev = (wt: Wt, raw: string): string | undefined => {
    const m = /^(.+)\^(\d+)$/.exec(raw);
    if (m) return wt.repo.commits.get(rev(wt, m[1]!) ?? "")?.parents[Number(m[2]) - 1];
    const s = raw.replace(/\^\{commit\}$/, "");
    return s === "HEAD"
      ? headOid(wt)
      : (wt.repo.refs.get(s) ??
          wt.repo.refs.get(`refs/heads/${s}`) ??
          (wt.repo.commits.has(s) || wt.repo.trees.has(s) ? s : undefined));
  };
  const treeOf = (repo: Repo, oid?: string) =>
    oid ? (repo.trees.get(oid) ?? repo.trees.get(repo.commits.get(oid)?.tree ?? "")) : undefined;
  const ancestors = (repo: Repo, start: string) => {
    const seen = new Set<string>();
    for (const q = [start]; q.length > 0;) {
      const cur = q.shift()!;
      if (!seen.has(cur)) {
        seen.add(cur);
        q.push(...(repo.commits.get(cur)?.parents ?? []));
      }
    }
    return seen;
  };
  const scan = (wt: Wt): Tree => {
    const out: Tree = new Map();
    const walk = (abs: string, rel: string) => {
      for (const d of NodeFS.readdirSync(abs, { withFileTypes: true })) {
        if (d.name === ".git") continue;
        const full = NodePath.join(abs, d.name);
        const child = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (NodeFS.existsSync(NodePath.join(full, ".git"))) {
            const oid = wts.get(real(full)) ? headOid(wts.get(real(full))!) : undefined;
            if (oid) out.set(child, { mode: "160000", oid });
          } else walk(full, child);
        } else if (d.isFile()) {
          const text = NodeFS.readFileSync(full, "utf8");
          const oid = sha1(`blob\0${text}`);
          wt.repo.blobs.set(oid, text);
          out.set(child, { mode: "100644", oid });
        }
      }
    };
    walk(wt.dir, "");
    return out;
  };
  const materialize = (wt: Wt, tree: Tree) => {
    for (const [p, e] of tree) {
      if (e.mode !== "100644") continue;
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(wt.dir, p)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(wt.dir, p), wt.repo.blobs.get(e.oid) ?? "");
    }
  };
  const addWt = (
    repo: Repo,
    dir: string,
    gitDir: string,
    branch: string | null,
    detached: string | null,
  ) => {
    const wt: Wt = { dir, gitDir, repo, branch, detached, reflog: [] };
    repo.wts.push(wt);
    wts.set(dir, wt);
    writeHead(wt);
    return wt;
  };
  const renderDiff = (
    wt: Wt,
    r1: string,
    r2: string,
    mode: "raw" | "name" | "numstat" | "patch",
    specs: ReadonlyArray<string>,
    src: string,
    dst: string,
    fail: () => never,
  ): Res => {
    const a = treeOf(wt.repo, rev(wt, r1));
    const b = treeOf(wt.repo, rev(wt, r2));
    if (!a || !b) return err(128, "fatal: bad object\n");
    const cs = [...new Set([...a.keys(), ...b.keys()])]
      .filter(parseSpecs(specs, fail))
      .sort(cmp)
      .flatMap((p) => {
        const prev = a.get(p);
        const next = b.get(p);
        return prev?.mode === next?.mode && prev?.oid === next?.oid ? [] : [{ p, prev, next }];
      });
    if (mode === "name") return ok(cs.map((c) => `${c.p}\0`).join(""));
    if (mode === "raw")
      return ok(
        cs
          .map(
            ({ p, prev, next }) =>
              `:${prev?.mode ?? "000000"} ${next?.mode ?? "000000"} ${prev?.oid ?? ZERO} ${next?.oid ?? ZERO} ${!prev ? "A" : !next ? "D" : "M"}\0${p}\0`,
          )
          .join(""),
      );
    const txt = (e?: Entry) =>
      e?.mode === "160000"
        ? `Subproject commit ${e.oid}\n`
        : (wt.repo.blobs.get(e?.oid ?? "") ?? "");
    if (mode === "numstat")
      return ok(
        cs
          .map(({ p, prev, next }) => {
            const d = patchText(txt(prev), txt(next));
            return `${d.added}\t${d.removed}\t${p}\0`;
          })
          .join(""),
      );
    const hp = (pfx: string, p: string, e?: Entry) =>
      e ? `${pfx}${p}${`${pfx}${p}`.includes(" ") ? "\t" : ""}` : "/dev/null";
    return ok(
      cs
        .map(({ p, prev, next }) => {
          const hdr = !prev
            ? `new file mode ${next!.mode}\n`
            : !next
              ? `deleted file mode ${prev.mode}\n`
              : "";
          return `diff --git ${src}${p} ${dst}${p}\n${hdr}index ${(prev?.oid ?? ZERO).slice(0, 7)}..${(next?.oid ?? ZERO).slice(0, 7)}${prev && next ? ` ${next.mode}` : ""}\n--- ${hp(src, p, prev)}\n+++ ${hp(dst, p, next)}\n${patchText(txt(prev), txt(next)).text}`;
        })
        .join(""),
    );
  };

  const runGit = (input: VcsProcess.VcsProcessInput): Res => {
    const fail = (): never => {
      throw new Error(`Unfaked git command: git ${input.args.join(" ")}`);
    };
    let cwd = input.cwd;
    let i = 0;
    while (i < input.args.length) {
      if (input.args[i] === "-C" && i + 1 < input.args.length) {
        cwd = NodePath.resolve(cwd, input.args[i + 1]!);
        i += 2;
      } else if (input.args[i] === "-c" && CFGS.has(input.args[i + 1] ?? "")) i += 2;
      else if (input.args[i]!.startsWith("-")) fail();
      else break;
    }
    const sub = input.args[i];
    const rest = input.args.slice(i + 1);
    const joined = rest.join(" ");
    const pfx2 = rest.slice(0, 2).join(" ");
    const wt = wtAt(cwd);
    const idxFile = input.env?.GIT_INDEX_FILE ?? NodePath.join(wt.repo.commonDir, "index");

    if (sub === "rev-parse") {
      if (joined === "--show-toplevel") return ok(`${wt.dir}\n`);
      if (joined === "--git-dir --git-common-dir")
        return ok(
          wt.gitDir === wt.repo.commonDir && real(cwd) === wt.dir
            ? ".git\n.git\n"
            : `${wt.gitDir}\n${wt.repo.commonDir}\n`,
        );
      if (rest.length === 3 && pfx2 === "--verify --quiet")
        return rev(wt, rest[2]!) ? ok(`${rev(wt, rest[2]!)}\n`) : err(1);
      if (
        joined ===
        "--path-format=absolute --git-common-dir --git-path index --show-toplevel --show-prefix --verify --quiet HEAD"
      ) {
        const head = headOid(wt);
        const rel = NodePath.relative(wt.dir, real(cwd)).split(NodePath.sep).join("/");
        return ok(
          `${wt.repo.commonDir}\n${wt.repo.commonDir}/index\n${wt.dir}\n${rel ? `${rel}/` : ""}\n${head ? `${head}\n` : ""}`,
        );
      }
    } else if (sub === "config" && rest.length === 3 && pfx2 === "--null --get-regexp") {
      const re = new RegExp(rest[2]!);
      const out = ["core.filemode", "core.ignorecase", "core.precomposeunicode"]
        .filter((k) => re.test(k))
        .map((k) => `${k}\ntrue\0`)
        .join("");
      return out ? ok(out) : err(1);
    } else if (sub === "log") {
      if (joined === "--walk-reflogs -n 512 --date=unix --format=%H %gd %gs HEAD --")
        return ok(wt.reflog.join(""));
      if (rest.length === 3 && pfx2 === "--no-walk --format=%H %T %ct %P%n%B") {
        const c = wt.repo.commits.get(rev(wt, rest[2]!) ?? "");
        return c
          ? ok(`${c.oid} ${c.tree} ${c.time} ${c.parents.join(" ")}\n${c.msg.trimEnd()}\n\n`)
          : err(128, `fatal: ambiguous argument '${rest[2]}'\n`);
      }
      if (rest.length >= 3 && pfx2 === "--no-walk=unsorted --format=%H %P") {
        let out = "";
        for (const spec of rest.slice(2)) {
          const c = wt.repo.commits.get(rev(wt, spec) ?? "");
          if (!c) return err(128, `fatal: ambiguous argument '${spec}': unknown revision\n`);
          out += `${c.oid} ${c.parents.join(" ")}\n`;
        }
        return ok(out);
      }
    } else if (sub === "read-tree" && joined === "--reset HEAD") {
      writeIdx(idxFile, headOid(wt) ? new Map(treeOf(wt.repo, headOid(wt))) : new Map());
      return ok();
    } else if (sub === "ls-files") {
      const idx = [...readIdx(idxFile).entries()];
      if (joined === "--full-name --sparse --stage -v -z")
        return ok(idx.map(([p, e]) => `H ${e.mode} ${e.oid} 0\t${p}\0`).join(""));
      if (joined === "--cached --stage -z -- *.worktrees/*")
        return ok(
          idx
            .filter(([p]) => /(?:^|\/)[^/]+\.worktrees\/[^/]+$/.test(p))
            .map(([p, e]) => `${e.mode} ${e.oid} 0\t${p}\0`)
            .join(""),
        );
    } else if (sub === "add" && joined === "-A -- .") {
      writeIdx(idxFile, scan(wt));
      return ok();
    } else if (sub === "write-tree" && rest.length === 0) {
      return ok(`${saveTree(wt.repo, readIdx(idxFile))}\n`);
    } else if (sub === "commit-tree" && rest.length >= 3 && rest.length % 2 === 1) {
      const parents: string[] = [];
      let msg = "";
      for (let k = 1; k < rest.length; k += 2) {
        if (rest[k] === "-p") parents.push(rest[k + 1]!);
        else if (rest[k] === "-m") msg = rest[k + 1]!;
        else fail();
      }
      return ok(`${saveCommit(wt.repo, rest[0]!, parents, msg).oid}\n`);
    } else if (
      sub === "update-ref" &&
      rest.length === 2 &&
      !rest[0]!.startsWith("-") &&
      !rest[1]!.startsWith("-")
    ) {
      wt.repo.refs.set(rest[0]!, rev(wt, rest[1]!) ?? rest[1]!);
      return ok();
    } else if (sub === "update-index" && joined === "-z --index-info") {
      const idx = readIdx(idxFile);
      for (const rec of (input.stdin ?? "").split("\0").filter(Boolean)) {
        const tab = rec.indexOf("\t");
        const [mode, oid] = rec.slice(0, tab).split(" ");
        if (mode === "0") idx.delete(rec.slice(tab + 1));
        else idx.set(rec.slice(tab + 1), { mode: mode as Entry["mode"], oid: oid! });
      }
      writeIdx(idxFile, idx);
      return ok();
    } else if (sub === "diff-tree") {
      if (
        rest.length === 7 &&
        rest.slice(0, 5).join(" ") === "-r -z --raw --no-abbrev --no-renames"
      )
        return renderDiff(wt, rest[5]!, rest[6]!, "raw", [], "a/", "b/", fail);
      if (
        rest.length === 8 &&
        rest.slice(0, 4).join(" ") === "-r -z --name-only --no-renames" &&
        rest[6] === "--" &&
        rest[7] === ":(top,glob)**/.gitattributes"
      )
        return renderDiff(wt, rest[4]!, rest[5]!, "name", [rest[7]!], "a/", "b/", fail);
    } else if (sub === "show" && rest.length === 3 && pfx2 === "-s --format=%B") {
      const c = wt.repo.commits.get(rev(wt, rest[2]!) ?? "");
      return c ? ok(`${c.msg.trimEnd()}\n\n`) : err(128, "fatal: bad object\n");
    } else if (sub === "worktree" && joined === "list --porcelain") {
      return ok(
        wt.repo.wts
          .map(
            (w) =>
              `worktree ${w.dir}\nHEAD ${headOid(w) ?? ZERO}\n${w.branch ? `branch refs/heads/${w.branch}` : "detached"}\n\n`,
          )
          .join(""),
      );
    } else if (sub === "merge-base") {
      const isAnc = rest.length === 3 && rest[0] === "--is-ancestor";
      if (!isAnc && !(rest.length === 2 && !rest[0]!.startsWith("-") && !rest[1]!.startsWith("-")))
        return fail();
      const [r1, r2] = isAnc ? [rest[1]!, rest[2]!] : [rest[0]!, rest[1]!];
      const o1 = rev(wt, r1);
      const o2 = rev(wt, r2);
      if (!o1 || !wt.repo.commits.has(o1))
        return err(128, `fatal: Not a valid commit name ${r1}\n`);
      if (!o2 || !wt.repo.commits.has(o2))
        return err(128, `fatal: Not a valid commit name ${r2}\n`);
      const anc2 = ancestors(wt.repo, o2);
      if (isAnc) return { code: anc2.has(o1) ? 0 : 1, stdout: "" };
      for (const c of ancestors(wt.repo, o1)) if (anc2.has(c)) return ok(`${c}\n`);
      return err(1);
    } else if (
      sub === "rev-list" &&
      rest.length === 2 &&
      rest[0] === "--count" &&
      rest[1]!.includes("..")
    ) {
      const [o1, o2] = rest[1]!.split("..").map((r) => rev(wt, r));
      if (!o1 || !o2) return err(128, "fatal: bad revision\n");
      const excl = ancestors(wt.repo, o1);
      return ok(`${[...ancestors(wt.repo, o2)].filter((c) => !excl.has(c)).length}\n`);
    } else if (
      sub === "for-each-ref" &&
      rest.length === 4 &&
      rest[0] === "--points-at" &&
      rest[2] === "--format=%(refname:short)" &&
      rest[3] === "refs/heads/"
    ) {
      const target = rev(wt, rest[1]!);
      return ok(
        [...wt.repo.refs.entries()]
          .filter(([r, oid]) => r.startsWith("refs/heads/") && oid === target)
          .map(([r]) => `${r.slice(11)}\n`)
          .sort(cmp)
          .join(""),
      );
    } else if (sub === "diff") {
      const dd = rest.indexOf("--");
      const before = dd === -1 ? rest : rest.slice(0, dd);
      const specs = dd === -1 ? [] : rest.slice(dd + 1);
      if (before.length < 2) return fail();
      const [r1, r2] = before.slice(-2) as [string, string];
      if (r1.startsWith("-") || r2.startsWith("-")) return fail();
      const flags = before.slice(0, -2);
      const fStr = flags.join(" ");
      if (fStr === "--raw -z --no-abbrev --no-renames --no-ext-diff")
        return renderDiff(wt, r1, r2, "raw", specs, "a/", "b/", fail);
      if (fStr === "--name-only -z --no-renames --no-ext-diff" && specs.length === 0)
        return renderDiff(wt, r1, r2, "name", [], "a/", "b/", fail);
      const mode =
        flags[0] === "--numstat" && flags[1] === "-z"
          ? "numstat"
          : flags[0] === "--patch"
            ? "patch"
            : fail();
      const tail = flags.slice(mode === "numstat" ? 2 : 1);
      if (!DIFF_BASE.every((flag, index) => tail[index] === flag)) return fail();
      let k = DIFF_BASE.length;
      if (tail[k] === "--no-renames") k++;
      if (
        tail.length !== k + 2 ||
        !tail[k]!.startsWith("--src-prefix=") ||
        !tail[k + 1]!.startsWith("--dst-prefix=")
      )
        fail();
      return renderDiff(wt, r1, r2, mode, specs, tail[k]!.slice(13), tail[k + 1]!.slice(13), fail);
    }
    return fail();
  };

  return {
    layer: Layer.succeed(VcsProcess.VcsProcess, {
      run: Effect.fn("FakeGit.run")(function* (input) {
        if (input.command !== "git")
          return yield* Effect.die(
            new Error(`Unfaked vcs command: ${input.command} ${input.args.join(" ")}`),
          );
        const res = runGit(input);
        if (res.stdout.length > 0) input.onStdoutChunk?.(Buffer.from(res.stdout));
        if (res.code !== 0 && !input.allowNonZeroExit)
          return yield* new VcsProcessExitError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            exitCode: ChildProcessSpawner.ExitCode(res.code),
            detail: res.stderr?.trim() || "Process exited with a non-zero status.",
          });
        return {
          exitCode: ChildProcessSpawner.ExitCode(res.code),
          stdout: res.stdout,
          stderr: res.stderr ?? "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }),
    }),
    initRepo(dir: string, branch = "main") {
      NodeFS.mkdirSync(dir, { recursive: true });
      const canon = real(dir);
      const commonDir = NodePath.join(canon, ".git");
      NodeFS.mkdirSync(NodePath.join(commonDir, "objects"), { recursive: true });
      addWt(
        {
          commonDir,
          blobs: new Map(),
          trees: new Map(),
          commits: new Map(),
          refs: new Map(),
          wts: [],
        },
        canon,
        commonDir,
        branch,
        null,
      );
      writeIdx(NodePath.join(commonDir, "index"), new Map());
    },
    commit(dir: string, msg: string, opts?: { scan?: boolean }) {
      const wt = wtAt(dir);
      const idx =
        opts?.scan === false ? readIdx(NodePath.join(wt.repo.commonDir, "index")) : scan(wt);
      const parent = headOid(wt);
      const c = saveCommit(wt.repo, saveTree(wt.repo, idx), parent ? [parent] : [], msg);
      if (wt.branch) wt.repo.refs.set(`refs/heads/${wt.branch}`, c.oid);
      else wt.detached = c.oid;
      wt.reflog.unshift(`${c.oid} HEAD@{${c.time}} commit: ${msg}\n`);
      writeHead(wt);
      writeIdx(NodePath.join(wt.repo.commonDir, "index"), idx);
      return c.oid;
    },
    addWorktree(mainDir: string, targetDir: string, opts: { branch?: string; detach?: boolean }) {
      const main = wtAt(mainDir);
      const oid = headOid(main)!;
      NodeFS.mkdirSync(targetDir, { recursive: true });
      const canon = real(targetDir);
      const gitDir = NodePath.join(main.repo.commonDir, "worktrees", NodePath.basename(canon));
      NodeFS.writeFileSync(NodePath.join(canon, ".git"), `gitdir: ${gitDir}\n`);
      if (opts.branch) main.repo.refs.set(`refs/heads/${opts.branch}`, oid);
      materialize(
        addWt(main.repo, canon, gitDir, opts.branch ?? null, opts.detach ? oid : null),
        treeOf(main.repo, oid)!,
      );
    },
    checkout(
      dir: string,
      target: string,
      opts?: { newBranch?: string; detach?: boolean; orphan?: boolean },
    ) {
      const wt = wtAt(dir);
      if (opts?.orphan) {
        wt.branch = target;
        wt.detached = null;
        writeHead(wt);
        return;
      }
      const oid = rev(wt, target)!;
      for (const rel of treeOf(wt.repo, headOid(wt))?.keys() ?? [])
        NodeFS.rmSync(NodePath.join(wt.dir, rel), { force: true });
      if (opts?.newBranch) {
        wt.repo.refs.set(`refs/heads/${opts.newBranch}`, oid);
        wt.branch = opts.newBranch;
        wt.detached = null;
      } else if (opts?.detach) {
        wt.branch = null;
        wt.detached = oid;
      }
      writeHead(wt);
      materialize(wt, treeOf(wt.repo, oid)!);
    },
    deleteBranch: (dir: string, branch: string) =>
      void wtAt(dir).repo.refs.delete(`refs/heads/${branch}`),
    addSubmodule(rootDir: string, relPath: string) {
      const root = wtAt(rootDir);
      const nested = wtAt(NodePath.join(root.dir, relPath));
      const modDir = NodePath.join(root.repo.commonDir, "modules", relPath);
      NodeFS.rmSync(NodePath.join(nested.dir, ".git"), { recursive: true, force: true });
      NodeFS.writeFileSync(
        NodePath.join(nested.dir, ".git"),
        `gitdir: ${NodePath.relative(nested.dir, modDir)}\n`,
      );
      nested.gitDir = nested.repo.commonDir = modDir;
      NodeFS.mkdirSync(NodePath.join(modDir, "objects"), { recursive: true });
      writeHead(nested);
      NodeFS.writeFileSync(
        NodePath.join(root.dir, ".gitmodules"),
        `[submodule "${relPath}"]\n\tpath = ${relPath}\n\turl = ./${relPath}\n`,
      );
      writeIdx(NodePath.join(root.repo.commonDir, "index"), scan(root));
    },
    setGitlink(dir: string, relPath: string, oid: string) {
      const idx = readIdx(NodePath.join(wtAt(dir).repo.commonDir, "index"));
      idx.set(relPath, { mode: "160000", oid });
      writeIdx(NodePath.join(wtAt(dir).repo.commonDir, "index"), idx);
    },
    updateRef: (dir: string, ref: string, target: string) =>
      void wtAt(dir).repo.refs.set(ref, rev(wtAt(dir), target)!),
    head: (dir: string, shortLen?: number) =>
      shortLen ? headOid(wtAt(dir))!.slice(0, shortLen) : headOid(wtAt(dir))!,
  };
}
