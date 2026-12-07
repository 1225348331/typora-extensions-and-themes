// Git commands for the command palette and the Extensions menu. Each one acts
// on the repository of the active document, or of the open folder when the
// document hasn't been saved yet.

import { createGit, dirname, shortMessage } from "./git.js";

const git = createGit(typora.process);

/**
 * The active document's repository: `root`, and for a saved document the
 * folder it is in (`dir`) and its file name, which names it to git from
 * there — whatever symlinks lie between `root` and the path Typora knows.
 */
async function repository() {
  const info = await typora.document.info();
  const path = info?.path ?? null;
  // No path: programs start in the open folder, else the home folder.
  const dir = path ? dirname(path) : undefined;
  const root = await git.root(dir);
  if (!root) throw new Error(path ? `“${info.name}” isn't in a Git repository.` : "This folder isn't a Git repository.");
  return { root, dir, name: path ? path.slice(dir.length).replace(/^[\\/]/, "") : null };
}

/** `{ dir, name }` of the saved document, or an error that says why there is none. */
function requireFile(repo) {
  if (!repo.name) throw new Error("Save the document first.");
  return repo;
}

/** After a merge, rebase or pull: say whether conflicts are waiting. */
async function reportConflicts(root, done) {
  const conflicts = await git.conflicts(root);
  if (conflicts.length) await typora.ui.toast(`Resolve ${conflicts.length} conflicted file${conflicts.length === 1 ? "" : "s"}, then commit.`);
  else await typora.ui.toast(done);
}

async function pickBranch(root, placeholder, { includeRemote }) {
  const { current, local, remote } = await git.branches(root);
  const items = [
    ...local.map((name) => ({ label: name, value: name })),
    ...(includeRemote ? remote.map((name) => ({ label: name, description: "remote", value: name })) : []),
  ];
  if (!items.length) {
    await typora.ui.toast("There is no other branch.");
    return null;
  }
  return typora.ui.quickPick(items, { placeholder: current ? `${placeholder} (on ${current})` : placeholder });
}

async function commitMessage(placeholder) {
  const message = await typora.ui.input({ prompt: "Commit message", placeholder });
  return message?.trim() ? message.trim() : null;
}

const COMMANDS = {
  async commit() {
    const { root } = await repository();
    const { branch, entries } = await git.status(root);
    if (!entries.length) return typora.ui.toast("Nothing to commit: the working tree is clean.");
    const staged = entries.some((entry) => entry.kind !== "untracked" && entry.kind !== "conflict" && entry.x !== ".");
    if (!staged && !(await typora.ui.confirm("Nothing is staged. Stage all changes and commit them?"))) return;
    const message = await commitMessage(branch.head ? `Commit to ${branch.head}` : "Commit");
    if (!message) return;
    if (!staged) await git.stageAll(root);
    await git.commit(root, message);
    await typora.ui.toast("Committed.");
  },

  async commitFile() {
    const { dir, name } = requireFile(await repository());
    const message = await commitMessage(`Commit “${name}”`);
    if (!message) return;
    // A new file must be known to git before `commit -- <file>` takes it.
    await git.stage(dir, [name]);
    await git.commit(dir, message, [name]);
    await typora.ui.toast(`Committed “${name}”.`);
  },

  async stageFile() {
    const { dir, name } = requireFile(await repository());
    await git.stage(dir, [name]);
    await typora.ui.toast(`Staged “${name}”.`);
  },

  async unstageFile() {
    const repo = requireFile(await repository());
    const { branch } = await git.status(repo.root);
    await git.unstage(repo.dir, [repo.name], { initial: !branch.oid });
    await typora.ui.toast(`Unstaged “${repo.name}”.`);
  },

  async stageAll() {
    const { root } = await repository();
    await git.stageAll(root);
    await typora.ui.toast("Staged all changes.");
  },

  async unstageAll() {
    const { root } = await repository();
    const { branch } = await git.status(root);
    await git.unstageAll(root, { initial: !branch.oid });
    await typora.ui.toast("Unstaged all changes.");
  },

  async push() {
    const { root } = await repository();
    const { branch } = await git.status(root);
    if (!branch.head) return typora.ui.toast("Switch to a branch before pushing.");
    await typora.ui.toast(`Pushing ${branch.head}…`);
    await git.push(root, branch);
    await typora.ui.toast(`Pushed ${branch.head}.`);
  },

  async pull() {
    const { root } = await repository();
    await typora.ui.toast("Pulling…");
    try {
      await git.pull(root);
    } catch (error) {
      if (!(await git.conflicts(root)).length) throw error;
    }
    await reportConflicts(root, "Pulled.");
  },

  async fetch() {
    const { root } = await repository();
    await typora.ui.toast("Fetching…");
    await git.fetch(root);
    await typora.ui.toast("Fetched.");
  },

  async switchBranch() {
    const { root } = await repository();
    const branch = await pickBranch(root, "Switch to branch", { includeRemote: false });
    if (!branch) return;
    await git.switchTo(root, branch);
    await typora.ui.toast(`Switched to ${branch}.`);
  },

  async newBranch() {
    const { root } = await repository();
    const name = (await typora.ui.input({ prompt: "New branch", placeholder: "Branch name" }))?.trim();
    if (!name) return;
    await git.createBranch(root, name);
    await typora.ui.toast(`Switched to a new branch, ${name}.`);
  },

  async merge() {
    const { root } = await repository();
    const branch = await pickBranch(root, "Merge into the current branch", { includeRemote: true });
    if (!branch) return;
    try {
      await git.merge(root, branch);
    } catch (error) {
      if (!(await git.conflicts(root)).length) throw error;
    }
    await reportConflicts(root, `Merged ${branch}.`);
  },

  async rebase() {
    const { root } = await repository();
    const branch = await pickBranch(root, "Rebase the current branch onto", { includeRemote: true });
    if (!branch) return;
    try {
      await git.rebase(root, branch);
    } catch (error) {
      if (!(await git.conflicts(root)).length) throw error;
    }
    await reportConflicts(root, `Rebased onto ${branch}.`);
  },
};

export function activate(ctx) {
  for (const [id, run] of Object.entries(COMMANDS)) {
    ctx.subscriptions.push(
      typora.commands.register(id, async () => {
        try {
          await run();
        } catch (error) {
          console.error(error);
          await typora.ui.toast(shortMessage(error));
        }
      }),
    );
  }
}
