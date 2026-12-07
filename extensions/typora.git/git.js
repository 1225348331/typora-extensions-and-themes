// Git for both sides of the extension: `main.js` passes `typora.process`, the
// detail page `typora.view.process`. Every call runs one `git` program and
// resolves with what it printed; nothing here touches the DOM.

/** Thrown when git exits non-zero; `message` is what git said. */
export class GitError extends Error {
  constructor(message, { code, stdout = "", stderr = "", args = [] } = {}) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
    this.args = args;
  }
}

// No prompts and no editors: there is no terminal to answer them, and a git
// waiting on one would hang until the timeout.
const ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_EDITOR: ":",
  GIT_SEQUENCE_EDITOR: ":",
  GIT_MERGE_AUTOEDIT: "no",
};

const decoder = () => new TextDecoder();

/** The folder a file is in, for either path style. */
export function dirname(path) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (index < 0) return path;
  if (index === 0) return path.slice(0, 1);
  // "C:\notes.md" → "C:\"
  if (index === 2 && path[1] === ":") return path.slice(0, 3);
  return path.slice(0, index);
}

/** `root` joined with a repo-relative path (git always uses `/`). */
export function joinPath(root, relative) {
  const windows = /^[A-Za-z]:\\/.test(root) || root.startsWith("\\\\");
  const tail = windows ? relative.replace(/\//g, "\\") : relative;
  return root.replace(/[\\/]+$/, "") + (windows ? "\\" : "/") + tail;
}

/**
 * `git status --porcelain=v2 --branch -z` → `{ branch, entries }`.
 * Each entry: `{ path, orig, x, y, kind }`, `kind` one of `changed`,
 * `renamed`, `conflict`, `untracked`; `x` / `y` are git's index and
 * work-tree letters, `.` for unchanged.
 */
export function parseStatus(text) {
  const branch = { oid: null, head: null, upstream: null, ahead: 0, behind: 0 };
  const entries = [];
  const fields = text.split("\0");
  // The last field of a record is the path, which may itself hold spaces.
  const split = (record, count) => {
    const parts = [];
    let rest = record;
    for (let i = 0; i < count - 1; i++) {
      const space = rest.indexOf(" ");
      if (space < 0) return null;
      parts.push(rest.slice(0, space));
      rest = rest.slice(space + 1);
    }
    parts.push(rest);
    return parts;
  };
  for (let i = 0; i < fields.length; i++) {
    const record = fields[i];
    if (!record) continue;
    if (record.startsWith("# ")) {
      const body = record.slice(2);
      const space = body.indexOf(" ");
      const key = space < 0 ? body : body.slice(0, space);
      const value = space < 0 ? "" : body.slice(space + 1);
      if (key === "branch.oid") branch.oid = value === "(initial)" ? null : value;
      else if (key === "branch.head") branch.head = value === "(detached)" ? null : value;
      else if (key === "branch.upstream") branch.upstream = value;
      else if (key === "branch.ab") {
        const match = /^\+(\d+) -(\d+)$/.exec(value);
        if (match) {
          branch.ahead = Number(match[1]);
          branch.behind = Number(match[2]);
        }
      }
      continue;
    }
    const type = record[0];
    if (type === "1") {
      const parts = split(record, 9);
      if (parts) entries.push({ path: parts[8], orig: null, x: parts[1][0], y: parts[1][1], kind: "changed" });
    } else if (type === "2") {
      const parts = split(record, 10);
      // With -z the original path is the next field.
      const orig = fields[++i] ?? null;
      if (parts) entries.push({ path: parts[9], orig, x: parts[1][0], y: parts[1][1], kind: "renamed" });
    } else if (type === "u") {
      const parts = split(record, 11);
      if (parts) entries.push({ path: parts[10], orig: null, x: parts[1][0], y: parts[1][1], kind: "conflict" });
    } else if (type === "?") {
      entries.push({ path: record.slice(2), orig: null, x: "?", y: "?", kind: "untracked" });
    }
  }
  return { branch, entries };
}

/** The rows of the Staged and Unstaged lists, as Otty and most Git clients show them. */
export function splitChanges(entries) {
  const staged = [];
  const unstaged = [];
  for (const entry of entries) {
    if (entry.kind === "untracked") unstaged.push({ ...entry, staged: false, letter: "?" });
    else if (entry.kind === "conflict") unstaged.push({ ...entry, staged: false, letter: "U" });
    else {
      if (entry.x !== ".") staged.push({ ...entry, staged: true, letter: entry.x });
      if (entry.y !== ".") unstaged.push({ ...entry, staged: false, letter: entry.y });
    }
  }
  return { staged, unstaged };
}

/** `--shortstat` → `{ additions, deletions }`. */
export function parseShortStat(text) {
  const additions = /(\d+) insertions?\(\+\)/.exec(text);
  const deletions = /(\d+) deletions?\(-\)/.exec(text);
  return { additions: additions ? Number(additions[1]) : 0, deletions: deletions ? Number(deletions[1]) : 0 };
}

/** A remote URL as a browser would open it: `git@host:a/b.git` → `https://host/a/b`. */
export function remoteWebUrl(url) {
  if (!url) return null;
  let web = url.trim();
  const scp = /^[\w.-]+@([^:/]+):(.+)$/.exec(web);
  if (scp) web = `https://${scp[1]}/${scp[2]}`;
  else web = web.replace(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\//, "https://$1/").replace(/^git:\/\//, "https://");
  // Credentials never belong in what the panel shows.
  web = web.replace(/^(https?:\/\/)[^@/]+@/, "$1");
  return /^https?:\/\//.test(web) ? web.replace(/\.git$/, "") : url.trim();
}

/**
 * Git commands run through `processApi` (`spawn(command, args, options)`
 * returning a handle with `onData`, `onExit`, `kill`).
 */
export function createGit(processApi) {
  async function run(cwd, args, { timeoutMs = 30_000, okCodes = [0] } = {}) {
    let child;
    try {
      child = await processApi.spawn("git", args, { ...(cwd ? { cwd } : {}), env: ENV });
    } catch (error) {
      const message = String(error?.message ?? error);
      throw new GitError(/not found|ENOENT|no such file/i.test(message) ? "Git isn't installed, or isn't on your PATH." : message, { args });
    }
    const out = [];
    const err = [];
    child.onData((bytes, stream) => (stream === "stderr" ? err : out).push(bytes));
    const timer = setTimeout(() => void child.kill().catch(() => {}), timeoutMs);
    const { code, signal } = await new Promise((resolve) => child.onExit(resolve));
    clearTimeout(timer);
    void child.detach?.()?.catch?.(() => {});
    const join = (chunks) => {
      const text = decoder();
      return chunks.map((chunk) => text.decode(chunk, { stream: true })).join("") + text.decode();
    };
    const stdout = join(out);
    const stderr = join(err);
    if (!okCodes.includes(code)) {
      const said = stderr.trim() || stdout.trim();
      const message = signal ? `git ${args[0]} was stopped (${signal}).` : said || `git ${args[0]} failed (${code}).`;
      throw new GitError(message, { code, stdout, stderr, args });
    }
    return { stdout, stderr, code };
  }

  const text = async (cwd, args, options) => (await run(cwd, args, options)).stdout;
  const trimmed = async (cwd, args, options) => (await text(cwd, args, options)).trim();

  /** The name and URL of `origin`, else of the first remote; null without one. */
  async function remote(root) {
    const names = (await trimmed(root, ["remote"])).split("\n").filter(Boolean);
    const name = names.includes("origin") ? "origin" : names[0];
    if (!name) return null;
    return { name, url: await trimmed(root, ["remote", "get-url", name]) };
  }

  return {
    run,

    /** The repository's top folder, or null outside a repository. */
    async root(cwd) {
      try {
        return (await trimmed(cwd, ["rev-parse", "--show-toplevel"])) || null;
      } catch (error) {
        if (error instanceof GitError && /not a git repository/i.test(error.message)) return null;
        throw error;
      }
    },

    /** Branch, tracking, changes and the diff size against HEAD. */
    async status(root) {
      const [raw, stat] = await Promise.all([
        text(root, ["-c", "core.quotepath=false", "status", "--porcelain=v2", "--branch", "-z"]),
        // No HEAD yet (a new repository): nothing to measure against.
        text(root, ["diff", "--shortstat", "HEAD"]).catch(() => ""),
      ]);
      return { ...parseStatus(raw), ...parseShortStat(stat) };
    },

    remote,

    /** One file's diff, or a new file's whole text as added lines. */
    async diff(root, entry) {
      if (entry.kind === "untracked") {
        if (entry.path.endsWith("/")) return "";
        // `--no-index` exits 1 when the files differ, which they always do here.
        return text(root, ["diff", "--no-index", "--", "/dev/null", entry.path], { okCodes: [0, 1] });
      }
      const args = ["-c", "core.quotepath=false", "diff", "--find-renames"];
      if (entry.staged) args.push("--cached");
      args.push("--", entry.path);
      if (entry.orig) args.push(entry.orig);
      return text(root, args);
    },

    async stage(root, paths) {
      await run(root, ["add", "-A", "--", ...paths]);
    },

    async unstage(root, paths, { initial = false } = {}) {
      // Before the first commit there is no HEAD to restore from.
      if (initial) await run(root, ["rm", "--cached", "-r", "-q", "--", ...paths]);
      else await run(root, ["restore", "--staged", "--", ...paths]);
    },

    async stageAll(root) {
      await run(root, ["add", "-A"]);
    },

    async unstageAll(root, { initial = false } = {}) {
      if (initial) await run(root, ["rm", "--cached", "-r", "-q", "."]);
      else await run(root, ["reset", "-q"]);
    },

    async commit(root, message, paths = null) {
      const args = ["commit", "-m", message];
      // Only these files, whatever else is staged (`git commit -- <paths>`).
      if (paths) args.push("--", ...paths);
      return trimmed(root, args);
    },

    async push(root, { head, upstream }) {
      if (upstream || !head) return run(root, ["push"], { timeoutMs: 120_000 });
      // A new branch: publish it to the main remote and track it.
      const target = await remote(root);
      if (!target) throw new GitError("This repository has no remote to push to.");
      return run(root, ["push", "--set-upstream", target.name, head], { timeoutMs: 120_000 });
    },

    pull: (root) => run(root, ["pull", "--no-edit"], { timeoutMs: 120_000 }),
    fetch: (root) => run(root, ["fetch", "--prune"], { timeoutMs: 120_000 }),

    /** `{ local, remote }` branch names, current branch first among `local`. */
    async branches(root) {
      const lines = (await text(root, ["for-each-ref", "--format=%(HEAD)%00%(refname)%00%(refname:short)", "refs/heads", "refs/remotes"]))
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\0"));
      const local = [];
      const remote = [];
      let current = null;
      for (const [head, ref, name] of lines) {
        if (ref.startsWith("refs/heads/")) {
          if (head === "*") current = name;
          else local.push(name);
        } else if (!ref.endsWith("/HEAD")) remote.push(name);
      }
      return { current, local, remote };
    },

    switchTo: (root, branch) => run(root, ["switch", branch]),
    createBranch: (root, branch) => run(root, ["switch", "-c", branch]),
    merge: (root, branch) => run(root, ["merge", "--no-edit", branch], { timeoutMs: 120_000 }),
    rebase: (root, branch) => run(root, ["rebase", branch], { timeoutMs: 120_000 }),

    /** Files left in conflict by a merge, rebase or pull. */
    async conflicts(root) {
      return (await text(root, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")).split("\n").filter(Boolean);
    },
  };
}

/** The first lines of what git said, short enough for a toast. */
export function shortMessage(error, limit = 240) {
  const message = String(error?.message ?? error)
    .split("\n")
    .filter((line) => !/^\s*hint:/i.test(line))
    .map((line) => line.replace(/^(error|fatal):\s*/i, "").trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(" ");
  return message.length > limit ? message.slice(0, limit - 1) + "…" : message;
}
