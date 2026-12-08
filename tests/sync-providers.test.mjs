import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
function load(id, fetch, limits = {}) {
  let handler;
  let source = readFileSync(new URL(`../extensions/typora.sync-${id}/main.js`, import.meta.url), "utf8");
  // Shrink upload thresholds so tests need not build hundreds of megabytes.
  for (const [name, value] of Object.entries(limits))
    source = source.replace(new RegExp(`const ${name} = [^;]+;`), `const ${name} = ${value};`);
  runInNewContext(source, {
    typora: {sync: {registerProvider: (_id, fn) => {handler = fn;}}, net: {fetch}},
    Uint8Array, TextEncoder, Blob, URLSearchParams, crypto, atob, btoa,
  });
  return handler;
}
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {status, headers});
test("Dropbox uses revision-conditional uploads and deletes", async () => {
  const calls = [];
  const run = load("dropbox", async (url, options) => {calls.push({url, options}); return json({rev: "new"});});
  assert.equal(await run({op: "write", root: "/Notes", path: "你好.md", accessToken: "token", data: btoa("hello"), version: "old"}), "new");
  const args = JSON.parse(calls[0].options.headers["Dropbox-API-Arg"]);
  assert.deepEqual(args.mode, {".tag": "update", update: "old"});
  assert.equal(args.path, "/Notes/你好.md");
  assert.equal(args.strict_conflict, true);
  await run({op: "remove", root: "/Notes", path: "你好.md", accessToken: "token", version: "old"});
  assert.equal(JSON.parse(calls[1].options.body).parent_rev, "old");
});
test("Dropbox does not interpret authorization errors as missing files", async () => {
  const run = load("dropbox", async () => json({error_summary: "expired_access_token"}, 401));
  const result = await run({op: "stat", root: "/Notes", path: "a.md", accessToken: "expired"});
  assert.equal(result.error.status, 401);
});
test("Google Drive preserves ambiguous duplicate names", async () => {
  const run = load("google-drive", async () => json({files: [{id: "1", name: "same.md"}, {id: "2", name: "same.md"}]}));
  const result = await run({op: "list", root: "folder", accessToken: "token"});
  assert.equal(result.error.status, 409);
});
const sha256 = async (text) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");
/** A one-file Drive: root "folder" holding a.md at `version`. */
function drive(version, upload) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({url, options});
    if (url.includes("?q=")) return json({files: [{id: "file", name: "a.md", mimeType: "text/plain", version}]});
    if (url.includes("/upload/")) return upload(url, options);
    return json({id: "file", name: "a.md", mimeType: "text/plain", version, parents: ["folder"]}, 200, {etag: `"e${version}"`});
  };
  return {calls, fetch};
}
test("Google Drive rejects upload acknowledgements paired with a newer version", async () => {
  const {calls, fetch} = drive("3", () => json({id: "file", version: "5", sha256Checksum: "0".repeat(64)}));
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", data: btoa("my edit")});
  assert.equal(result.error.status, 412);
  assert.equal(calls.find(c => c.options.method === "PATCH").options.headers["If-Match"], '"e3"');
});
test("Google Drive refuses a stale version before uploading", async () => {
  const {calls, fetch} = drive("4", () => {throw Error("must not upload");});
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", data: btoa("my edit")});
  assert.equal(result.error.status, 412);
  assert.ok(!calls.some(c => c.options.method === "PATCH"));
});
test("Google Drive confirms an upload by its checksum, without downloading it", async () => {
  const digest = await sha256("my edit");
  const {calls, fetch} = drive("3", () => json({id: "file", version: "4", sha256Checksum: digest}));
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", data: btoa("my edit")});
  assert.equal(result, "4");
  assert.ok(!calls.some(c => c.url.includes("alt=media")));
});
test("Google Drive sends large files through a resumable session", async () => {
  const digest = await sha256("0123456789");
  const session = "https://www.googleapis.com/upload/drive/v3/files?upload_id=xyz";
  const {calls, fetch} = drive("3", (url, options) => url === session
    ? json({id: "file", version: "4", sha256Checksum: digest})
    : new Response(null, {status: 200, headers: {location: session}}));
  const run = load("google-drive", fetch, {SIMPLE_UPLOAD_LIMIT: 4});
  assert.equal(await run({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", data: btoa("0123456789")}), "4");
  const [start, put] = calls.filter(c => c.url.includes("/upload/"));
  assert.match(start.url, /\/files\/file\?uploadType=resumable/);
  assert.equal(start.options.headers["If-Match"], '"e3"');
  assert.equal(start.options.headers["X-Upload-Content-Length"], "10");
  assert.equal(put.options.method, "PUT");
  assert.equal(new TextDecoder().decode(put.options.body), "0123456789");
});
test("Google Drive lists versions and reuses known paths within a pass", async () => {
  let lists = 0;
  const run = load("google-drive", async (url) => {
    if (url.includes("?q=")) {
      lists++;
      return url.includes("%27folder%27")
        ? json({files: [{id: "sub", name: "sub", mimeType: "application/vnd.google-apps.folder", version: "1"}]})
        : json({files: [{id: "file", name: "a.md", mimeType: "text/plain", version: "7"}]});
    }
    return json({id: "file", name: "a.md", mimeType: "text/plain", version: "7", parents: ["sub"]}, 200, {etag: "e"});
  });
  const listed = await run({op: "list", root: "folder", path: "sub", accessToken: "token"});
  assert.equal(JSON.stringify(listed.map(f => [f.path, f.version])), '[["sub/a.md","7"]]');
  assert.equal(lists, 2);
  assert.equal((await run({op: "stat", root: "folder", path: "sub/a.md", accessToken: "token"})).version, "7");
  assert.equal(lists, 2);
});
test("Google Drive walks the tree again when a known file moved", async () => {
  let lists = 0, parents = ["elsewhere"];
  const run = load("google-drive", async (url) => {
    if (url.includes("?q=")) {
      lists++;
      return json({files: [{id: "file", name: "a.md", mimeType: "text/plain", version: "7"}]});
    }
    const reply = json({id: "file", name: "a.md", mimeType: "text/plain", version: "7", parents}, 200, {etag: "e"});
    parents = ["folder"];
    return reply;
  });
  await run({op: "list", root: "folder", path: "", accessToken: "token"});
  assert.equal((await run({op: "stat", root: "folder", path: "a.md", accessToken: "token"})).version, "7");
  assert.equal(lists, 2);
});
test("Dropbox exposes its account root without calling get_metadata with an empty path", async () => {
  const run = load("dropbox", async () => {throw Error("unexpected metadata call");});
  const result = await run({op: "stat", root: "", path: "", accessToken: "token"});
  assert.equal(result.directory, true);
  assert.equal(result.path, "");
});

test("Dropbox uploads large files through a session that keeps the conditional commit", async () => {
  const calls = [];
  const run = load("dropbox", async (url, options) => {
    calls.push({method: url.split("/2/")[1], args: JSON.parse(options.headers["Dropbox-API-Arg"]), body: new TextDecoder().decode(options.body)});
    return url.endsWith("start") ? json({session_id: "s"}) : url.endsWith("finish") ? json({rev: "new"}) : json(null);
  }, {UPLOAD_LIMIT: 4, CHUNK: 3});
  assert.equal(await run({op: "write", root: "/Notes", path: "big.bin", accessToken: "token", data: btoa("abcdefgh"), version: "old"}), "new");
  assert.deepEqual(calls.map(c => [c.method, c.body]), [
    ["files/upload_session/start", "abc"],
    ["files/upload_session/append_v2", "def"],
    ["files/upload_session/finish", "gh"],
  ]);
  assert.deepEqual(calls[1].args.cursor, {session_id: "s", offset: 3});
  assert.deepEqual(calls[2].args.cursor, {session_id: "s", offset: 6});
  assert.deepEqual(calls[2].args.commit.mode, {".tag": "update", update: "old"});
  assert.equal(calls[2].args.commit.strict_conflict, true);
});
test("Google Drive explains failures with the file and Drive's reason", async () => {
  const run = load("google-drive", async () =>
    json({error: {code: 403, message: "The user's Drive storage quota has been exceeded.", errors: [{reason: "storageQuotaExceeded"}]}}, 403));
  const result = await run({op: "list", root: "folder", path: "notes", accessToken: "token"});
  assert.equal(result.error.status, 403);
  assert.equal(result.error.message, "Google Drive couldn't list “notes”: Your Google Drive storage is full. (storageQuotaExceeded)");
});
test("Google Drive reports 403 rate limits as retryable", async () => {
  const run = load("google-drive", async () =>
    json({error: {code: 403, message: "User Rate Limit Exceeded", errors: [{reason: "userRateLimitExceeded"}]}}, 403, {"retry-after": "7"}));
  const result = await run({op: "stat", root: "folder", path: "a.md", accessToken: "token"});
  assert.equal(result.error.status, 429);
  assert.equal(result.error.retryAfter, 7000);
});
test("Google Drive falls back to Drive's message, then the HTTP status", async () => {
  let body = {error: {message: "Something odd"}};
  const run = load("google-drive", async () => body === null ? new Response("<html>", {status: 502}) : json(body, 400));
  assert.match((await run({op: "stat", root: "folder", path: "a.md", accessToken: "token"})).error.message, /check “a\.md”: Something odd$/);
  body = null;
  assert.match((await run({op: "stat", root: "folder", path: "a.md", accessToken: "token"})).error.message, /HTTP 502$/);
});
