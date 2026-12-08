import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { VcsProcessExitError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

type Entry = { mode: "100644" | "160000"; oid: string };
type Tree = Map<string, Entry>;
type Commit = { oid: string; tree: string; parents: string[]; message: string; time: number };
type Reflog = { oid: string; time: number; message: string };
type Repo = {
  commonDir: string;
  blobs: Map<string, string>;
  trees: Map<string, Tree>;
  commits: Map<string, Commit>;
  refs: Map<string, string>;
  worktrees: Worktree[];
};
type Worktree = {
  dir: string;
  gitDir: string;
  repo: Repo;
  branch: string | null;
  detached: string | null;
  reflog: Reflog[];
};

const ZERO = "0".repeat(40);
const sha1 = (s: string) => crypto.createHash("sha1").update(s).digest("hex");
const real = (p: string) => (fs.existsSync(p) ? fs.realpathSync.native(p) : path.resolve(p));
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const toLines = (s: string) => (s === "" ? [] : s.replace(/\n$/, "").split("\n"));

function diffLines(oldText: string, newText: string) {
  const a = toLines(oldText);
  const b = toLines(newText);
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const ops: Array<{ op: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      ops.push({ op: " ", line: a[i++]! });
      j++;
    } else if (j < b.length && (i === a.length || dp[i]![j + 1]! >= dp[i + 1]![j]!)) {
      ops.push({ op: "+", line: b[j++]! });
      added++;
    } else {
      ops.push({ op: "-", line: a[i++]! });
      removed++;
    }
  }
  const rng = (n: number) => (n === 0 ? "0,0" : n === 1 ? "1" : `1,${n}`);
  const hunk = `@@ -${rng(a.length)} +${rng(b.length)} @@\n${ops.map((o) => `${o.op}${o.line}\n`).join("")}`;
  return { added, removed, hunk };
}

function matchesPathspecs(filePath: string, specs: ReadonlyArray<string>): boolean {
  const matchLit = (p: string) => filePath === p || filePath.startsWith(`${p}/`);
  const pos: string[] = [];
  for (const s of specs) {
    if (s.startsWith(":(exclude,top,literal)")) {
      if (matchLit(s.slice(22))) return false;
    } else if (s.startsWith(":(exclude,literal)")) {
      if (matchLit(s.slice(18))) return false;
    } else {
      pos.push(s);
    }
  }
  if (pos.length === 0 || pos.includes(":(top)")) return true;
  return pos.some((s) => {
    if (s === ":(top,glob)**/.gitattributes") {
      return filePath === ".gitattributes" || filePath.endsWith("/.gitattributes");
    }
    return matchLit(s.startsWith(":(top,literal)") ? s.slice(14) : s);
  });
}

export function createFakeGit() {
  let clock = 1_700_000_000;
  const worktrees = new Map<string, Worktree>();

  const wtAt = (cwd: string): Worktree => {
    let cur = real(cwd);
    while (true) {
      const hit = worktrees.get(cur);
      if (hit) return hit;
      const parent = path.dirname(cur);
      if (parent === cur) throw new Error(`No fake git repo for cwd: ${cwd}`);
      cur = parent;
    }
  };
  const headOid = (wt: Worktree) =>
    wt.branch ? wt.repo.refs.get(`refs/heads/${wt.branch}`) : (wt.detached ?? undefined);
  const writeHead = (wt: Worktree) => {
    fs.mkdirSync(wt.gitDir, { recursive: true });
    fs.writeFileSync(
      path.join(wt.gitDir, "HEAD"),
      wt.branch ? `ref: refs/heads/${wt.branch}\n` : `${wt.detached ?? ""}\n`,
    );
  };
  const readIdx = (file: string): Tree => {
    if (!fs.existsSync(file)) return new Map();
    const raw = fs.readFileSync(file, "utf8").trim();
    return raw ? new Map(JSON.parse(raw) as Array<[string, Entry]>) : new Map();
  };
  const writeIdx = (file: string, tree: Tree) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...tree.entries()].sort(([a], [b]) => cmp(a, b))));
  };
  const saveTree = (repo: Repo, tree: Tree) => {
    const sorted = [...tree.entries()].sort(([a], [b]) => cmp(a, b));
    const oid = sha1(`tree\0${sorted.map(([p, e]) => `${e.mode} ${e.oid} ${p}`).join("\n")}`);
    repo.trees.set(oid, new Map(sorted));
    return oid;
  };
  const saveCommit = (repo: Repo, tree: string, parents: string[], message: string) => {
    const time = ++clock;
    const oid = sha1(`commit\0${JSON.stringify({ tree, parents, message, time })}`);
    const commit: Commit = { oid, tree, parents, message, time };
    repo.commits.set(oid, commit);
    return commit;
  };
  const resolveRev = (wt: Worktree, raw: string): string | undefined => {
    const m = /^(.+)\^(\d+)$/.exec(raw);
    if (m) {
      const base = resolveRev(wt, m[1]!);
      return base ? wt.repo.commits.get(base)?.parents[Number(m[2]) - 1] : undefined;
    }
    const rev = raw.replace(/\^\{commit\}$/, "");
    if (rev === "HEAD") return headOid(wt);
    return (
      wt.repo.refs.get(rev) ??
      wt.repo.refs.get(`refs/heads/${rev}`) ??
      (wt.repo.commits.has(rev) || wt.repo.trees.has(rev) ? rev : undefined)
    );
  };
  const treeOf = (repo: Repo, oid: string): Tree | undefined =>
    repo.trees.get(oid) ?? repo.trees.get(repo.commits.get(oid)?.tree ?? "");
  const ancestors = (repo: Repo, start: string) => {
    const seen = new Set<string>();
    const q = [start];
    while (q.length > 0) {
      const cur = q.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const p of repo.commits.get(cur)?.parents ?? []) q.push(p);
    }
    return seen;
  };
  const scanWorktree = (wt: Worktree): Tree => {
    const entries: Tree = new Map();
    const walk = (abs: string, rel: string) => {
      for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
        if (d.name === ".git") continue;
        const full = path.join(abs, d.name);
        const child = rel ? `${rel}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (fs.existsSync(path.join(full, ".git"))) {
            const nested = worktrees.get(real(full));
            const oid = nested ? headOid(nested) : undefined;
            if (oid) entries.set(child, { mode: "160000", oid });
          } else {
            walk(full, child);
          }
        } else if (d.isFile()) {
          const text = fs.readFileSync(full, "utf8");
          const oid = sha1(`blob\0${text}`);
          wt.repo.blobs.set(oid, text);
          entries.set(child, { mode: "100644", oid });
        }
      }
    };
    walk(wt.dir, "");
    return entries;
  };
  const materialize = (wt: Worktree, tree: Tree) => {
    for (const [p, e] of tree) {
      if (e.mode !== "100644") continue;
      const full = path.join(wt.dir, p);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, wt.repo.blobs.get(e.oid) ?? "");
    }
  };
  const recordCommit = (wt: Worktree, idx: Tree, message: string) => {
    const parent = headOid(wt);
    const tree = saveTree(wt.repo, idx);
    const commit = saveCommit(wt.repo, tree, parent ? [parent] : [], message);
    if (wt.branch) wt.repo.refs.set(`refs/heads/${wt.branch}`, commit.oid);
    else wt.detached = commit.oid;
    wt.reflog.unshift({ oid: commit.oid, time: commit.time, message: `commit: ${message}` });
    writeHead(wt);
    writeIdx(path.join(wt.repo.commonDir, "index"), idx);
    return commit.oid;
  };
  const diffTrees = (repo: Repo, a: Tree, b: Tree, specs: ReadonlyArray<string>) => {
    const paths = [...new Set([...a.keys(), ...b.keys()])]
      .filter((p) => matchesPathspecs(p, specs))
      .sort(cmp);
    return paths.flatMap((p) => {
      const prev = a.get(p);
      const next = b.get(p);
      if (prev && next && prev.mode === next.mode && prev.oid === next.oid) return [];
      return [{ path: p, prev, next }];
    });
  };
  const formatRaw = (changes: ReturnType<typeof diffTrees>) =>
    changes
      .map(({ path: p, prev, next }) => {
        const status = !prev ? "A" : !next ? "D" : "M";
        return `:${prev?.mode ?? "000000"} ${next?.mode ?? "000000"} ${prev?.oid ?? ZERO} ${next?.oid ?? ZERO} ${status}\0${p}\0`;
      })
      .join("");

  const runGit = (input: VcsProcess.VcsProcessInput): { code: number; stdout: string; stderr?: string } => {
    const failUnknown = (): never => {
      throw new Error(`Unfaked git command: git ${input.args.join(" ")}`);
    };
    let cwd = input.cwd;
    let i = 0;
    while (i < input.args.length) {
      if (input.args[i] === "-C") {
        cwd = path.resolve(cwd, input.args[i + 1]!);
        i += 2;
      } else if (input.args[i] === "-c") {
        i += 2;
      } else if (input.args[i] === "--no-optional-locks") {
        i += 1;
      } else break;
    }
    const sub = input.args[i];
    const rest = input.args.slice(i + 1);
    const wt = wtAt(cwd);
    const idxFile = input.env?.GIT_INDEX_FILE ?? path.join(wt.repo.commonDir, "index");
    const ok = (stdout = "") => ({ code: 0, stdout });

    if (sub === "rev-parse") {
      if (rest.join(" ") === "--show-toplevel") return ok(`${wt.dir}\n`);
      if (rest.join(" ") === "--git-dir --git-common-dir") return ok(`${wt.gitDir}\n${wt.repo.commonDir}\n`);
      if (rest[0] === "--verify" && rest[1] === "--quiet" && rest.length === 3) {
        const oid = resolveRev(wt, rest[2]!);
        return oid ? ok(`${oid}\n`) : { code: 1, stdout: "" };
      }
      if (rest.join(" ") === "--path-format=absolute --git-common-dir --git-path index --show-toplevel --show-prefix --verify --quiet HEAD") {
        const head = headOid(wt);
        const rel = path.relative(wt.dir, real(cwd)).split(path.sep).join("/");
        const prefix = rel ? `${rel}/` : "";
        return ok(`${wt.repo.commonDir}\n${wt.repo.commonDir}/index\n${wt.dir}\n${prefix}\n${head ? `${head}\n` : ""}`);
      }
      return failUnknown();
    }
    if (sub === "config" && rest[0] === "--null" && rest[1] === "--get-regexp" && rest.length === 3) {
      const re = new RegExp(rest[2]!);
      const entries = [["core.filemode", "true"], ["core.ignorecase", "true"], ["core.autocrlf", "false"]]
        .filter(([k]) => re.test(k!))
        .map(([k, v]) => `${k}\n${v}\0`)
        .join("");
      return entries ? ok(entries) : { code: 1, stdout: "" };
    }
    if (sub === "log") {
      if (rest[0] === "--walk-reflogs") {
        return ok(wt.reflog.map((r) => `${r.oid} HEAD@{${r.time}} ${r.message}\n`).join(""));
      }
      if (rest[0] === "--no-walk" && rest[1] === "--format=%H %T %ct %P%n%B" && rest.length === 3) {
        const oid = resolveRev(wt, rest[2]!);
        const c = oid ? wt.repo.commits.get(oid) : undefined;
        if (!c) return { code: 128, stdout: "", stderr: `fatal: ambiguous argument '${rest[2]}'\n` };
        return ok(`${c.oid} ${c.tree} ${c.time} ${c.parents.join(" ")}\n${c.message.trimEnd()}\n\n`);
      }
      if (rest[0] === "--no-walk=unsorted" && rest[1] === "--format=%H %P") {
        const out: string[] = [];
        for (const spec of rest.slice(2)) {
          const oid = resolveRev(wt, spec);
          const c = oid ? wt.repo.commits.get(oid) : undefined;
          if (!c) return { code: 128, stdout: "", stderr: `fatal: ambiguous argument '${spec}': unknown revision\n` };
          out.push(c.parents.length ? `${c.oid} ${c.parents.join(" ")}\n` : `${c.oid} \n`);
        }
        return ok(out.join(""));
      }
      return failUnknown();
    }
    if (sub === "read-tree" && rest.join(" ") === "--reset HEAD") {
      const head = headOid(wt);
      writeIdx(idxFile, head ? new Map(treeOf(wt.repo, head)) : new Map());
      return ok();
    }
    if (sub === "ls-files") {
      const idx = readIdx(idxFile);
      if (rest.join(" ") === "--full-name --sparse --stage -v -z") {
        return ok([...idx.entries()].map(([p, e]) => `H ${e.mode} ${e.oid} 0\t${p}\0`).join(""));
      }
      if (rest.join(" ") === "--cached --stage -z -- *.worktrees/*") {
        return ok(
          [...idx.entries()]
            .filter(([p]) => /(?:^|\/)[^/]+\.worktrees\/[^/]+$/.test(p))
            .map(([p, e]) => `${e.mode} ${e.oid} 0\t${p}\0`)
            .join(""),
        );
      }
      return failUnknown();
    }
    if (sub === "add" && rest.join(" ") === "-A -- .") {
      writeIdx(idxFile, scanWorktree(wt));
      return ok();
    }
    if (sub === "write-tree" && rest.length === 0) return ok(`${saveTree(wt.repo, readIdx(idxFile))}\n`);
    if (sub === "commit-tree") {
      const tree = rest[0]!;
      const parents: string[] = [];
      let message = "";
      for (let k = 1; k < rest.length; k += 2) {
        if (rest[k] === "-p") parents.push(rest[k + 1]!);
        else if (rest[k] === "-m") message = rest[k + 1]!;
        else return failUnknown();
      }
      return ok(`${saveCommit(wt.repo, tree, parents, message).oid}\n`);
    }
    if (sub === "update-ref" && rest.length === 2) {
      wt.repo.refs.set(rest[0]!, resolveRev(wt, rest[1]!) ?? rest[1]!);
      return ok();
    }
    if (sub === "update-index" && rest.join(" ") === "-z --index-info") {
      const idx = readIdx(idxFile);
      for (const rec of (input.stdin ?? "").split("\0").filter(Boolean)) {
        const tab = rec.indexOf("\t");
        const parts = rec.slice(0, tab).split(" ");
        const p = rec.slice(tab + 1);
        if (parts[0] === "0") idx.delete(p);
        else idx.set(p, { mode: parts[0] as Entry["mode"], oid: parts[1]! });
      }
      writeIdx(idxFile, idx);
      return ok();
    }
    if (sub === "diff-tree") {
      const dd = rest.indexOf("--");
      const beforeDd = dd === -1 ? rest : rest.slice(0, dd);
      const specs = dd === -1 ? [] : rest.slice(dd + 1);
      const a = treeOf(wt.repo, resolveRev(wt, beforeDd.at(-2)!) ?? "");
      const b = treeOf(wt.repo, resolveRev(wt, beforeDd.at(-1)!) ?? "");
      if (!a || !b) return { code: 128, stdout: "", stderr: "fatal: bad object\n" };
      const changes = diffTrees(wt.repo, a, b, specs);
      if (beforeDd.includes("--raw")) return ok(formatRaw(changes));
      if (beforeDd.includes("--name-only")) return ok(changes.map((c) => `${c.path}\0`).join(""));
      return failUnknown();
    }
    if (sub === "show" && rest[0] === "-s" && rest[1] === "--format=%B" && rest.length === 3) {
      const oid = resolveRev(wt, rest[2]!);
      const c = oid ? wt.repo.commits.get(oid) : undefined;
      return c ? ok(`${c.message.trimEnd()}\n\n`) : { code: 128, stdout: "", stderr: "fatal: bad object\n" };
    }
    if (sub === "worktree" && rest.join(" ") === "list --porcelain") {
      return ok(
        wt.repo.worktrees
          .map((w) => `worktree ${w.dir}\nHEAD ${headOid(w) ?? ZERO}\n${w.branch ? `branch refs/heads/${w.branch}` : "detached"}\n\n`)
          .join(""),
      );
    }
    if (sub === "merge-base") {
      const isAnc = rest[0] === "--is-ancestor";
      const [r1, r2] = isAnc ? [rest[1], rest[2]] : [rest[0], rest[1]];
      if (!r1 || !r2 || rest.length !== (isAnc ? 3 : 2)) return failUnknown();
      const o1 = resolveRev(wt, r1);
      const o2 = resolveRev(wt, r2);
      if (!o1 || !wt.repo.commits.has(o1)) return { code: 128, stdout: "", stderr: `fatal: Not a valid commit name ${r1}\n` };
      if (!o2 || !wt.repo.commits.has(o2)) return { code: 128, stdout: "", stderr: `fatal: Not a valid commit name ${r2}\n` };
      const anc2 = ancestors(wt.repo, o2);
      if (isAnc) return { code: anc2.has(o1) ? 0 : 1, stdout: "" };
      for (const c of ancestors(wt.repo, o1)) if (anc2.has(c)) return ok(`${c}\n`);
      return { code: 1, stdout: "" };
    }
    if (sub === "rev-list" && rest[0] === "--count" && rest.length === 2 && rest[1]!.includes("..")) {
      const [r1, r2] = rest[1]!.split("..");
      const o1 = resolveRev(wt, r1!);
      const o2 = resolveRev(wt, r2!);
      if (!o1 || !o2) return { code: 128, stdout: "", stderr: "fatal: bad revision\n" };
      const excl = ancestors(wt.repo, o1);
      const count = [...ancestors(wt.repo, o2)].filter((c) => !excl.has(c)).length;
      return ok(`${count}\n`);
    }
    if (sub === "for-each-ref" && rest[0] === "--points-at" && rest[2] === "--format=%(refname:short)" && rest[3] === "refs/heads/") {
      const target = resolveRev(wt, rest[1]!);
      const names = [...wt.repo.refs.entries()]
        .filter(([r, oid]) => r.startsWith("refs/heads/") && oid === target)
        .map(([r]) => r.slice(11))
        .sort(cmp);
      return ok(names.map((n) => `${n}\n`).join(""));
    }
    if (sub === "diff") {
      const dd = rest.indexOf("--");
      const beforeDd = dd === -1 ? rest : rest.slice(0, dd);
      const specs = dd === -1 ? [] : rest.slice(dd + 1);
      const srcPfx = beforeDd.find((a) => a.startsWith("--src-prefix="))?.slice(13) ?? "a/";
      const dstPfx = beforeDd.find((a) => a.startsWith("--dst-prefix="))?.slice(13) ?? "b/";
      const revs = beforeDd.filter((a) => !a.startsWith("-"));
      if (revs.length !== 2) return failUnknown();
      const o1 = resolveRev(wt, revs[0]!);
      const o2 = resolveRev(wt, revs[1]!);
      const a = o1 ? treeOf(wt.repo, o1) : undefined;
      const b = o2 ? treeOf(wt.repo, o2) : undefined;
      if (!a || !b) return { code: 128, stdout: "", stderr: "fatal: bad revision\n" };
      const changes = diffTrees(wt.repo, a, b, specs);
      if (beforeDd.includes("--raw")) return ok(formatRaw(changes));
      if (beforeDd.includes("--name-only")) return ok(changes.map((c) => `${c.path}\0`).join(""));
      if (beforeDd.includes("--numstat")) {
        return ok(
          changes
            .map(({ path: p, prev, next }) => {
              const t1 = prev?.mode === "160000" ? `Subproject commit ${prev.oid}\n` : (wt.repo.blobs.get(prev?.oid ?? "") ?? "");
              const t2 = next?.mode === "160000" ? `Subproject commit ${next.oid}\n` : (wt.repo.blobs.get(next?.oid ?? "") ?? "");
              const { added, removed } = diffLines(t1, t2);
              return `${added}\t${removed}\t${p}\0`;
            })
            .join(""),
        );
      }
      if (beforeDd.includes("--patch")) {
        const tab = (p: string) => (p.includes(" ") ? "\t" : "");
        return ok(
          changes
            .map(({ path: p, prev, next }) => {
              const t1 = prev?.mode === "160000" ? `Subproject commit ${prev.oid}\n` : (wt.repo.blobs.get(prev?.oid ?? "") ?? "");
              const t2 = next?.mode === "160000" ? `Subproject commit ${next.oid}\n` : (wt.repo.blobs.get(next?.oid ?? "") ?? "");
              const { hunk } = diffLines(t1, t2);
              const mode = !prev ? `new file mode ${next!.mode}\n` : !next ? `deleted file mode ${prev.mode}\n` : "";
              const fromH = prev ? `${srcPfx}${p}${tab(`${srcPfx}${p}`)}` : "/dev/null";
              const toH = next ? `${dstPfx}${p}${tab(`${dstPfx}${p}`)}` : "/dev/null";
              return `diff --git ${srcPfx}${p} ${dstPfx}${p}\n${mode}index ${(prev?.oid ?? ZERO).slice(0, 7)}..${(next?.oid ?? ZERO).slice(0, 7)}${prev && next ? ` ${next.mode}` : ""}\n--- ${fromH}\n+++ ${toH}\n${hunk}`;
            })
            .join(""),
        );
      }
      return failUnknown();
    }
    return failUnknown();
  };

  return {
    layer: Layer.succeed(VcsProcess.VcsProcess, {
      run: (input) =>
        Effect.suspend(() => {
          if (input.command !== "git") {
            return Effect.die(new Error(`Unfaked vcs command: ${input.command} ${input.args.join(" ")}`));
          }
          const res = runGit(input);
          if (res.stdout.length > 0) input.onStdoutChunk?.(Buffer.from(res.stdout));
          if (res.code !== 0 && !input.allowNonZeroExit) {
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: ChildProcessSpawner.ExitCode(res.code),
                detail: res.stderr?.trim() || "Process exited with a non-zero status.",
              }),
            );
          }
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(res.code),
            stdout: res.stdout,
            stderr: res.stderr ?? "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        }),
    }),
    initRepo(dir: string, branch = "main") {
      fs.mkdirSync(dir, { recursive: true });
      const canon = real(dir);
      const commonDir = path.join(canon, ".git");
      fs.mkdirSync(path.join(commonDir, "objects"), { recursive: true });
      const repo: Repo = { commonDir, blobs: new Map(), trees: new Map(), commits: new Map(), refs: new Map(), worktrees: [] };
      const wt: Worktree = { dir: canon, gitDir: commonDir, repo, branch, detached: null, reflog: [] };
      repo.worktrees.push(wt);
      worktrees.set(canon, wt);
      writeHead(wt);
      writeIdx(path.join(commonDir, "index"), new Map());
    },
    commit(dir: string, message: string, opts?: { scan?: boolean }) {
      const wt = wtAt(dir);
      const idx = opts?.scan === false ? readIdx(path.join(wt.repo.commonDir, "index")) : scanWorktree(wt);
      return recordCommit(wt, idx, message);
    },
    addWorktree(mainDir: string, targetDir: string, opts: { branch?: string; detach?: boolean }) {
      const main = wtAt(mainDir);
      const oid = headOid(main)!;
      fs.mkdirSync(targetDir, { recursive: true });
      const canon = real(targetDir);
      const gitDir = path.join(main.repo.commonDir, "worktrees", path.basename(canon));
      fs.writeFileSync(path.join(canon, ".git"), `gitdir: ${gitDir}\n`);
      if (opts.branch) main.repo.refs.set(`refs/heads/${opts.branch}`, oid);
      const wt: Worktree = { dir: canon, gitDir, repo: main.repo, branch: opts.branch ?? null, detached: opts.detach ? oid : null, reflog: [] };
      main.repo.worktrees.push(wt);
      worktrees.set(canon, wt);
      writeHead(wt);
      materialize(wt, treeOf(main.repo, oid)!);
    },
    checkout(dir: string, target: string, opts?: { newBranch?: string; detach?: boolean; orphan?: boolean }) {
      const wt = wtAt(dir);
      if (opts?.orphan) {
        wt.branch = target;
        wt.detached = null;
        writeHead(wt);
        return;
      }
      const oid = resolveRev(wt, target)!;
      if (opts?.newBranch) {
        wt.repo.refs.set(`refs/heads/${opts.newBranch}`, oid);
        wt.branch = opts.newBranch;
        wt.detached = null;
      } else if (opts?.detach) {
        wt.branch = null;
        wt.detached = oid;
      }
      writeHead(wt);
    },
    deleteBranch(dir: string, branch: string) {
      wtAt(dir).repo.refs.delete(`refs/heads/${branch}`);
    },
    addSubmodule(rootDir: string, relPath: string) {
      const root = wtAt(rootDir);
      const nested = wtAt(path.join(root.dir, relPath));
      const modGitDir = path.join(root.repo.commonDir, "modules", relPath);
      fs.rmSync(path.join(nested.dir, ".git"), { recursive: true, force: true });
      fs.writeFileSync(path.join(nested.dir, ".git"), `gitdir: ${path.relative(nested.dir, modGitDir)}\n`);
      nested.gitDir = modGitDir;
      writeHead(nested);
      fs.writeFileSync(path.join(root.dir, ".gitmodules"), `[submodule "${relPath}"]\n\tpath = ${relPath}\n\turl = ./${relPath}\n`);
      const idx = scanWorktree(root);
      writeIdx(path.join(root.repo.commonDir, "index"), idx);
    },
    setGitlink(dir: string, relPath: string, oid: string) {
      const wt = wtAt(dir);
      const idx = readIdx(path.join(wt.repo.commonDir, "index"));
      idx.set(relPath, { mode: "160000", oid });
      writeIdx(path.join(wt.repo.commonDir, "index"), idx);
    },
    updateRef(dir: string, ref: string, target: string) {
      const wt = wtAt(dir);
      wt.repo.refs.set(ref, resolveRev(wt, target)!);
    },
    head(dir: string, shortLen?: number) {
      const oid = headOid(wtAt(dir))!;
      return shortLen ? oid.slice(0, shortLen) : oid;
    },
  };
}
