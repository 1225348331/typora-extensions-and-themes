# Git

Git for the documents you write, without leaving Typora.

## The Git tab

Open it from **View ▸ Git** or the detail panel's tab strip. It shows the
repository of the active document (or of the open folder, for a document
that isn't saved yet):

- the branch, how far it is ahead of or behind its upstream, the size of
  your changes, and the remote;
- **Commit** — write a message and commit what's staged (everything, when
  nothing is); ⌘Enter / Ctrl+Enter commits;
- **▾** — Push, Pull, Fetch, Switch Branch, Merge and Rebase;
- **Staged** and **Unstaged** files. Click a file to see its diff;
  hover for Stage / Unstage, Open File and View Diff; double-click to open
  it. The ⊕ / ⊖ next to a list stages or unstages all of it.

The tab looks again every few seconds while it shows, and after every save.

## Commands

In the command palette (*Git: …*) and under **Extensions ▸ Git**:
Commit…, Commit Current File…, Stage / Unstage Current File,
Stage / Unstage All Changes, Push, Pull, Fetch, Switch Branch…,
New Branch…, Merge Branch… and Rebase onto Branch….

Pushing a branch that has no upstream yet publishes it to `origin` (or the
only remote) and tracks it.

## Permissions

`process: ["git"]` — runs the `git` on your `PATH`, as you. Git runs your
repository's hooks and credential helpers as usual. Nothing is sent
anywhere except by the Git commands you choose (push, pull, fetch).

Requires Git, and *Settings ▸ Extensions ▸ Allow extensions to run
programs* (on by default).
