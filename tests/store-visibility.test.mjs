import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ROOT, EXTENSIONS_DIR, checkManifest, readManifest } from "../scripts/lib.mjs";
import { extensionPage, homePage } from "../scripts/site.mjs";

test("unlisted must be a boolean and Data Sync is a valid tag", () => {
  const id = "typora.sync-dropbox";
  const manifest = readManifest(id);
  for (const unlisted of [undefined, false, true]) {
    const result = checkManifest({ ...manifest, unlisted }, join(EXTENSIONS_DIR, id), id);
    assert.deepEqual(result.errors, []);
    assert.ok(!result.warnings.some((warning) => warning.includes("unlisted")));
  }
  for (const unlisted of ["true", 1, null]) {
    assert.ok(checkManifest({ ...manifest, unlisted }, join(EXTENSIONS_DIR, id), id).errors.includes("unlisted must be a boolean."));
  }
});

test("a sync provider's changes flag must be a boolean", () => {
  for (const id of ["typora.sync-dropbox", "typora.sync-google-drive"]) {
    const manifest = readManifest(id);
    assert.equal(manifest.contributes.syncProviders[0].changes, true);
    assert.deepEqual(checkManifest(manifest, join(EXTENSIONS_DIR, id), id).errors, []);
    const withFlag = (changes) => ({ ...manifest, contributes: { ...manifest.contributes, syncProviders: [{ ...manifest.contributes.syncProviders[0], changes }] } });
    assert.ok(checkManifest(withFlag("yes"), join(EXTENSIONS_DIR, id), id).errors.includes("contributes.syncProviders[0].changes must be a boolean."));
    const waiting = (changes) => ({ ...manifest, contributes: { ...manifest.contributes, syncProviders: [{ ...manifest.contributes.syncProviders[0], changes, waitForChanges: true }] } });
    assert.deepEqual(checkManifest(waiting(true), join(EXTENSIONS_DIR, id), id).errors, []);
    assert.ok(checkManifest(waiting(false), join(EXTENSIONS_DIR, id), id).errors.includes("contributes.syncProviders[0].waitForChanges needs changes."));
  }
});

test("built store lists the sync providers under Data Sync", () => {
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: ROOT, stdio: "pipe" });
  const read = (path) => readFileSync(join(ROOT, "dist", "extensions", path), "utf8");
  const home = read("index.html");
  const sitemap = read("sitemap.xml");
  const catalog = JSON.parse(read("index.json"));
  assert.match(home, /data-tag="data-sync"/);
  for (const id of ["typora.sync-dropbox", "typora.sync-google-drive"]) {
    assert.ok(home.includes(`class="card" href="/${id}/"`));
    assert.ok(sitemap.includes(`/${id}/`));
    const page = read(`${id}/index.html`);
    assert.doesNotMatch(page, /name="robots" content="noindex"/);
    assert.match(page, /and search for <strong>/);
    const entry = catalog.extensions.find((entry) => entry.id === id);
    assert.equal(entry.unlisted, undefined);
    assert.deepEqual(entry.tags, ["Data Sync"]);
    assert.ok(existsSync(join(ROOT, "dist", "extensions", new URL(entry.download.url).pathname)));
  }
});

test("an unlisted extension keeps its page and package but leaves browsing", () => {
  const id = "typora.sync-dropbox";
  const manifest = { ...readManifest(id), unlisted: true };
  const entry = { ...JSON.parse(readFileSync(join(ROOT, "dist", "extensions", "index.json"), "utf8")).extensions.find((e) => e.id === id), unlisted: true };
  const origin = "https://extensions.typora.io";
  assert.ok(!homePage({ entries: [entry], assets: {}, origin }).includes(id));
  const page = extensionPage({ entry, manifest, files: [], readme: "", assets: {}, origin });
  assert.match(page, /name="robots" content="noindex"/);
  assert.ok(page.includes(`typora://extension/${id}`));
  assert.doesNotMatch(page, /and search for <strong>/);
  for (const unlisted of [false, undefined]) {
    assert.ok(homePage({ entries: [{ ...entry, unlisted }], assets: {}, origin }).includes(`class="card" href="/${id}/"`));
  }
});
