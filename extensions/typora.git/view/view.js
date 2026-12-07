// The Git tab: the active document's repository — branch, remote, changes —
// with Commit, Push / Pull / Fetch, Merge and Rebase, and per-file stage,
// diff and open. Modelled on Otty's Git tab.

import { createGit, dirname, joinPath, remoteWebUrl, shortMessage, splitChanges } from "../git.js";

const view = window.typora.view;
const git = createGit(view.process);
const app = document.getElementById("app");

/** Rows per list; a repository with thousands of changes stays responsive. */
const MAX_ROWS = 400;
/** How often to look again while the tab shows (it unloads when hidden). */
const POLL_MS = 3000;

const state = {
  /** Where git runs: the active document's folder, else the open folder. */
  cwd: undefined,
  /** The host told us about the active file (older hosts don't). */
  knowsFile: false,
  noPlace: false,
  loaded: false,
  root: null,
  status: null,
  remote: null,
  remoteRoot: null,
  error: null,
  busy: null,
  message: null,
  menu: null,
  composing: false,
  /** Rows whose diff shows, by `rowKey`; their text, once read. */
  open: new Set(),
  diffs: new Map(),
};

// ── Icons (14 px line glyphs, currentColor) ─────────────────────────────

const ICONS = {
  plus: '<circle cx="7" cy="7" r="5.75"/><path d="M7 4.5v5M4.5 7h5"/>',
  minus: '<circle cx="7" cy="7" r="5.75"/><path d="M4.5 7h5"/>',
  eye: '<path d="M1.25 7S3.5 2.75 7 2.75 12.75 7 12.75 7 10.5 11.25 7 11.25 1.25 7 1.25 7Z"/><circle cx="7" cy="7" r="1.75"/>',
  open: '<path d="M8.5 2.25h3.25V5.5M11.75 2.25 6.5 7.5"/><path d="M10.75 8.25v2.5a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1h2.5"/>',
  chevron: '<path d="m4.5 5.75 2.5 2.5 2.5-2.5"/>',
};

function icon(name, size = 14) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = ICONS[name];
  return svg;
}

/** `el("div.a.b", { title }, ...children)` */
function el(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split(".");
  const node = document.createElement(tag || "div");
  if (classes.length) node.className = classes.join(" ");
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key in node && key !== "list") node[key] = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) node.append(child);
  return node;
}

function iconButton(name, title, onClick) {
  return el(
    "button.icon-button",
    {
      type: "button",
      title,
      "aria-label": title,
      onClick: (event) => {
        event.stopPropagation();
        onClick();
      },
    },
    icon(name),
  );
}

// ── Loading ─────────────────────────────────────────────────────────────

let loading = null;
let loadAgain = false;
let shown = "";

/** Read the repository again; calls made meanwhile collapse into one more. */
function refresh() {
  if (loading) {
    loadAgain = true;
    return loading;
  }
  loading = load().finally(() => {
    loading = null;
    if (loadAgain) {
      loadAgain = false;
      void refresh();
    }
  });
  return loading;
}

async function load() {
  const cwd = state.cwd;
  try {
    const root = state.noPlace ? null : await git.root(cwd);
    if (cwd !== state.cwd) return void (loadAgain = true);
    if (!root) {
      Object.assign(state, { root: null, status: null, error: null });
    } else {
      const status = await git.status(root);
      if (root !== state.remoteRoot) {
        state.remote = await git.remote(root).catch(() => null);
        state.remoteRoot = root;
      }
      if (cwd !== state.cwd) return void (loadAgain = true);
      Object.assign(state, { root, status, error: null });
    }
  } catch (error) {
    Object.assign(state, { root: null, status: null, error: shortMessage(error) });
  }
  state.loaded = true;
  // Draw only what changed: an unchanged poll leaves hover and scroll alone.
  const next = JSON.stringify([state.root, state.status, state.remote, state.error, state.noPlace]);
  if (next === shown) return;
  shown = next;
  state.diffs.clear();
  render();
}

// ── Actions ─────────────────────────────────────────────────────────────

/** Run one git operation with the panel marked busy, then show where things stand. */
async function act(label, operation, done) {
  if (state.busy) return;
  state.busy = label;
  state.menu = null;
  state.message = null;
  render();
  try {
    const result = await operation();
    if (done) state.message = { text: typeof done === "function" ? done(result) : done, ok: true };
  } catch (error) {
    state.message = { text: shortMessage(error, 600), ok: false };
  } finally {
    state.busy = null;
    shown = "";
    await refresh();
    render();
  }
}

/** A merge, rebase or pull that stopped on conflicts isn't an error to report twice. */
async function allowConflicts(operation) {
  try {
    await operation();
    return 0;
  } catch (error) {
    const conflicts = await git.conflicts(state.root);
    if (!conflicts.length) throw error;
    return conflicts.length;
  }
}

const conflictsOr = (done) => (count) =>
  count ? `${count} conflicted file${count === 1 ? "" : "s"}: resolve them, then commit.` : done;

const hasStaged = () => splitChanges(state.status?.entries ?? []).staged.length > 0;
const isInitial = () => !state.status?.branch.oid;

function stageEntry(entry) {
  const paths = [entry.path, ...(entry.orig ? [entry.orig] : [])];
  if (entry.staged) void act("Unstaging…", () => git.unstage(state.root, paths, { initial: isInitial() }));
  else void act("Staging…", () => git.stage(state.root, paths));
}

function stageAll(stage) {
  if (stage) void act("Staging…", () => git.stageAll(state.root));
  else void act("Unstaging…", () => git.unstageAll(state.root, { initial: isInitial() }));
}

function commit() {
  const message = composer.text.value.trim();
  if (!message || state.busy) {
    composer.text.focus();
    return;
  }
  const stageFirst = !hasStaged();
  void act(
    "Committing…",
    async () => {
      if (stageFirst) await git.stageAll(state.root);
      await git.commit(state.root, message);
      composer.text.value = "";
      state.composing = false;
    },
    "Committed.",
  );
}

function openFile(entry) {
  void view.openFile?.(joinPath(state.root, entry.path))?.catch?.((error) => {
    state.message = { text: shortMessage(error), ok: false };
    render();
  });
}

const canOpen = (entry) => !!view.openFile && entry.letter !== "D" && !entry.path.endsWith("/");
const hasDiff = (entry) => !entry.path.endsWith("/");

// ── Menu (Commit ▾) ─────────────────────────────────────────────────────

function actionsMenu() {
  const { branch } = state.status;
  const ahead = branch.ahead ? `↑${branch.ahead}` : "";
  const behind = branch.behind ? `↓${branch.behind}` : "";
  return [
    { label: "Push", note: ahead, run: () => act(`Pushing${branch.head ? ` ${branch.head}` : ""}…`, () => git.push(state.root, branch), "Pushed.") },
    { label: "Pull", note: behind, run: () => act("Pulling…", () => allowConflicts(() => git.pull(state.root)), conflictsOr("Pulled.")) },
    { label: "Fetch", run: () => act("Fetching…", () => git.fetch(state.root), "Fetched.") },
    "-",
    { label: "Switch Branch…", run: () => showBranches("switch") },
    { label: "Merge…", run: () => showBranches("merge") },
    { label: "Rebase…", run: () => showBranches("rebase") },
  ];
}

const BRANCH_ACTIONS = {
  switch: {
    title: "Switch to",
    remote: false,
    run: (name) => act("Switching…", () => git.switchTo(state.root, name), `Switched to ${name}.`),
  },
  merge: {
    title: "Merge into the current branch",
    remote: true,
    run: (name) => act("Merging…", () => allowConflicts(() => git.merge(state.root, name)), conflictsOr(`Merged ${name}.`)),
  },
  rebase: {
    title: "Rebase the current branch onto",
    remote: true,
    run: (name) => act("Rebasing…", () => allowConflicts(() => git.rebase(state.root, name)), conflictsOr(`Rebased onto ${name}.`)),
  },
};

async function showBranches(kind) {
  const action = BRANCH_ACTIONS[kind];
  state.menu = [{ title: action.title }, { label: "Loading…", disabled: true }];
  render();
  try {
    const { local, remote } = await git.branches(state.root);
    const names = [...local.map((name) => ({ name })), ...(action.remote ? remote.map((name) => ({ name, note: "remote" })) : [])];
    if (state.menu === null) return;
    state.menu = [
      { title: action.title },
      ...(names.length
        ? names.map(({ name, note }) => ({ label: name, note, run: () => action.run(name) }))
        : [{ label: "No other branches", disabled: true }]),
    ];
  } catch (error) {
    state.menu = null;
    state.message = { text: shortMessage(error), ok: false };
  }
  render();
}

function renderMenu() {
  if (!state.menu) return null;
  const menu = el(
    "div.menu",
    { role: "menu" },
    state.menu.map((item) => {
      if (item === "-") return el("div.menu-separator", { role: "separator" });
      if (item.title) return el("div.menu-title", {}, item.title);
      return el(
        "button.menu-item",
        {
          type: "button",
          role: "menuitem",
          disabled: item.disabled,
          onClick: (event) => {
            event.stopPropagation();
            item.run?.();
          },
        },
        el("span", {}, item.label),
        item.note ? el("span.note", {}, item.note) : null,
      );
    }),
  );
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...menu.querySelectorAll(".menu-item:not(:disabled)")];
    const index = items.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? index + 1 : index - 1;
    items[(next + items.length) % items.length]?.focus();
  });
  queueMicrotask(() => menu.querySelector(".menu-item:not(:disabled)")?.focus());
  return menu;
}

// ── Commit composer (kept across renders so typing isn't interrupted) ────

const composer = (() => {
  const text = el("textarea", { placeholder: "Message", rows: 3, spellcheck: true, "aria-label": "Commit message" });
  const hint = el("span.composer-hint");
  const submit = el("button.primary", { type: "button", onClick: commit }, "Commit");
  const cancel = el(
    "button",
    {
      type: "button",
      onClick: () => {
        state.composing = false;
        render();
      },
    },
    "Cancel",
  );
  const root = el("div.composer", {}, text, el("div.composer-actions", {}, hint, cancel, submit));
  text.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      commit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      state.composing = false;
      render();
    }
  });
  text.addEventListener("input", () => (submit.disabled = !!state.busy || !text.value.trim()));
  return { root, text, hint, submit };
})();

function updateComposer() {
  composer.root.hidden = !state.composing;
  composer.hint.textContent = hasStaged() ? "Commits the staged files" : "Nothing staged: commits all";
  composer.submit.title = `${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+"}Enter`;
  composer.submit.disabled = !!state.busy || !composer.text.value.trim();
}

// ── Rendering ───────────────────────────────────────────────────────────

const rowKey = (entry) => `${entry.staged ? "s" : "u"}\u0000${entry.path}`;

function letterClass(entry) {
  if (entry.staged) return "staged";
  if (entry.kind === "untracked") return "untracked";
  if (entry.kind === "conflict") return "conflict";
  return "modified";
}

function summary() {
  const { branch, additions, deletions } = state.status;
  const name = branch.head ?? `HEAD (detached at ${branch.oid?.slice(0, 7) ?? "?"})`;
  let stat = "";
  if (additions || deletions) stat = [additions ? `+${additions}` : "", deletions ? `−${deletions}` : ""].filter(Boolean).join("  ");
  else if (!branch.upstream) stat = state.remote ? "not published" : "no remote";
  else if (!branch.ahead && !branch.behind) stat = "up to date";
  else stat = [branch.ahead ? `↑${branch.ahead}` : "", branch.behind ? `↓${branch.behind}` : ""].filter(Boolean).join(" ");
  const tracking = branch.upstream ? `Tracking ${branch.upstream}` + (branch.ahead || branch.behind ? ` (↑${branch.ahead} ↓${branch.behind})` : "") : "";
  const web = remoteWebUrl(state.remote?.url);
  return el(
    "section.summary",
    {},
    el("div.branch-line", {}, el("div.branch", { title: [name, tracking].filter(Boolean).join("\n") }, name), stat ? el("div.stat", { title: tracking || undefined }, stat) : null),
    web ? el("div.remote", { title: `${state.remote.name}: ${web}` }, web) : null,
  );
}

function toolbar() {
  const changes = state.status.entries.length > 0;
  const busy = !!state.busy;
  return el(
    "div.toolbar",
    {},
    el(
      "div.split",
      {},
      el(
        "button.main",
        {
          type: "button",
          disabled: busy || (!changes && !state.composing),
          title: state.composing ? "Commit with this message" : "Write a commit message",
          onClick: () => {
            if (state.composing) return commit();
            state.composing = true;
            state.menu = null;
            render();
            composer.text.focus();
          },
        },
        "Commit",
      ),
      el(
        "button.more",
        {
          type: "button",
          disabled: busy,
          title: "Push, Pull, Fetch, Branches",
          "aria-haspopup": "menu",
          "aria-expanded": String(!!state.menu),
          onClick: (event) => {
            event.stopPropagation();
            state.menu = state.menu ? null : actionsMenu();
            render();
          },
        },
        icon("chevron", 12),
      ),
    ),
    state.busy ? el("div.busy", {}, state.busy) : null,
    renderMenu(),
  );
}

function diffBlock(entry) {
  const key = rowKey(entry);
  const diff = state.diffs.get(key);
  if (diff === undefined) {
    state.diffs.set(key, null);
    git
      .diff(state.root, entry)
      .then((text) => state.diffs.set(key, text))
      .catch((error) => state.diffs.set(key, error))
      .finally(() => state.open.has(key) && render());
  }
  if (diff === undefined || diff === null) return el("div.diff", {}, el("div.diff-note", {}, "Loading…"));
  if (diff instanceof Error) return el("div.diff", {}, el("div.diff-note", {}, shortMessage(diff)));
  if (!diff.trim()) return el("div.diff", {}, el("div.diff-note", {}, "No changes to show."));
  const lines = diff.replace(/\n$/, "").split("\n");
  const shownLines = lines.slice(0, 3000);
  return el(
    "div.diff",
    {},
    el(
      "pre",
      {},
      shownLines.map((line) => {
        let kind = "";
        if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(line)) kind = ".meta";
        else if (line.startsWith("@@")) kind = ".hunk";
        else if (line.startsWith("+")) kind = ".add";
        else if (line.startsWith("-")) kind = ".del";
        return el(`span.line${kind}`, {}, line || " ");
      }),
    ),
    lines.length > shownLines.length ? el("div.diff-note", {}, `${lines.length - shownLines.length} more lines`) : null,
  );
}

function row(entry) {
  const key = rowKey(entry);
  const open = state.open.has(key);
  const name = entry.orig ? `${entry.orig} → ${entry.path}` : entry.path;
  const actions = [
    iconButton(entry.staged ? "minus" : "plus", entry.staged ? "Unstage File" : "Stage File", () => stageEntry(entry)),
    canOpen(entry) ? iconButton("open", "Open File", () => openFile(entry)) : null,
    hasDiff(entry) ? iconButton("eye", open ? "Hide Diff" : "View Diff", () => toggleDiff(entry)) : null,
  ];
  const line = el(
    "div.row",
    {
      role: "listitem",
      title: name,
      tabindex: 0,
      "aria-expanded": hasDiff(entry) ? String(open) : undefined,
      onClick: () => hasDiff(entry) && toggleDiff(entry),
      onDblclick: () => canOpen(entry) && openFile(entry),
      onKeydown: (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (hasDiff(entry)) toggleDiff(entry);
        }
      },
    },
    el(`span.letter.${letterClass(entry)}`, { title: describe(entry) }, entry.letter),
    // LRM keeps leading dots and slashes where they belong under `direction: rtl`.
    el("span.path", {}, `‎${name}‎`),
    el("span.row-actions", {}, actions),
  );
  if (open) line.classList.add("open");
  if (entry.letter === "D") line.classList.add("deleted");
  return open ? [line, diffBlock(entry)] : [line];
}

function describe(entry) {
  if (entry.kind === "untracked") return "Untracked";
  if (entry.kind === "conflict") return "Conflict";
  const what = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", T: "Type changed" }[entry.letter] ?? entry.letter;
  return entry.staged ? `${what} (staged)` : what;
}

function toggleDiff(entry) {
  const key = rowKey(entry);
  if (state.open.has(key)) state.open.delete(key);
  else state.open.add(key);
  render();
}

function section(title, entries, headerAction) {
  if (!entries.length) return null;
  return el(
    "section.section",
    { role: "list", "aria-label": title },
    el("div.section-header", {}, el("span", {}, `${title} (${entries.length})`), headerAction),
    entries.slice(0, MAX_ROWS).flatMap(row),
    entries.length > MAX_ROWS ? el("div.more-rows", {}, `${entries.length - MAX_ROWS} more`) : null,
  );
}

function emptyState(title, detail) {
  return el("div.empty", {}, el("div", {}, title), detail ? el("div.detail", {}, detail) : null);
}

// A success note goes away by itself; an error stays until the next action.
let messageTimer = 0;
let timedMessage = null;
function expireMessage() {
  if (!state.message?.ok || timedMessage === state.message) return;
  const message = (timedMessage = state.message);
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    if (state.message !== message) return;
    state.message = null;
    render();
  }, 4000);
}

function render() {
  expireMessage();
  const scroll = document.scrollingElement?.scrollTop ?? 0;
  updateComposer();
  if (!state.loaded) return app.replaceChildren();
  if (state.error) return app.replaceChildren(emptyState("Git isn't available here", state.error));
  if (state.noPlace) return app.replaceChildren(emptyState("Not a Git repository", "Save the document, or open a folder, to see its Git status."));
  if (!state.root || !state.status) {
    state.composing = false;
    return app.replaceChildren(emptyState("Not a Git repository", "Shows the Git status of the folder the document is in."));
  }

  const { staged, unstaged } = splitChanges(state.status.entries);
  // Diffs of rows that went away (committed, discarded) close.
  const keys = new Set([...staged, ...unstaged].map(rowKey));
  for (const key of state.open) if (!keys.has(key)) state.open.delete(key);

  const parts = [
    summary(),
    el("div.separator"),
    toolbar(),
    composer.root,
    state.message ? el(`div.message${state.message.ok ? ".ok" : ""}`, { role: state.message.ok ? "status" : "alert" }, state.message.text) : null,
    section("Staged", staged, iconButton("minus", "Unstage All", () => stageAll(false))),
    section("Unstaged", unstaged, iconButton("plus", "Stage All", () => stageAll(true))),
    staged.length || unstaged.length ? null : el("div.clean", {}, "Working tree clean"),
  ];
  app.replaceChildren(...parts.filter(Boolean));
  if (document.scrollingElement) document.scrollingElement.scrollTop = scroll;
}

// ── Wiring ──────────────────────────────────────────────────────────────

document.addEventListener("click", (event) => {
  if (state.menu && !event.target.closest?.(".menu")) {
    state.menu = null;
    render();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.menu) {
    event.preventDefault();
    state.menu = null;
    render();
  }
});

if (view.onActiveFile) {
  let first = true;
  view.onActiveFile((file) => {
    state.knowsFile = true;
    const cwd = file.path ? dirname(file.path) : (file.folder ?? undefined);
    state.noPlace = !cwd;
    if (cwd !== state.cwd) {
      state.cwd = cwd;
      // Another repository: its diffs and draft state don't carry over.
      state.open.clear();
      state.menu = null;
    }
    first = false;
    void refresh();
  });
  // A host that has the call but sends nothing (no permission): look anyway.
  setTimeout(() => first && !state.knowsFile && void refresh(), 600);
} else {
  void refresh();
}

setInterval(() => {
  if (document.visibilityState === "visible" && !state.busy) void refresh();
}, POLL_MS);
window.addEventListener("focus", () => void refresh());
