import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
const sha = (text) => createHash("sha256").update(text).digest("hex");
/** A sync `write` file as the host hands it over; a slice names a byte range. */
const syncFile = (text) => {
  const bytes = Buffer.from(text);
  return {hash: sha(bytes), size: bytes.length, slice: (start = 0, end = bytes.length) => ({range: bytes.subarray(start, end).toString()})};
};
/** What a request carried as its body, as text. */
const sent = (body) => body?.range !== undefined ? body.range : body instanceof Uint8Array ? new TextDecoder().decode(body) : body;
/** A host response for `saveTo`: the body went to disk, `file` names it. */
const stored = (text, init = {}) => Object.defineProperty(new Response(null, init), "file", {value: {hash: sha(text), size: Buffer.byteLength(text)}});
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
  assert.equal(await run({op: "write", root: "/Notes", path: "你好.md", accessToken: "token", file: syncFile("hello"), version: "old"}), "new");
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
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", file: syncFile("my edit")});
  assert.equal(result.error.status, 412);
  assert.equal(calls.find(c => c.options.method === "PATCH").options.headers["If-Match"], '"e3"');
});
test("Google Drive refuses a stale version before uploading", async () => {
  const {calls, fetch} = drive("4", () => {throw Error("must not upload");});
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", file: syncFile("my edit")});
  assert.equal(result.error.status, 412);
  assert.ok(!calls.some(c => c.options.method === "PATCH"));
});
test("Google Drive confirms an upload by its checksum, without downloading it", async () => {
  const digest = await sha256("my edit");
  const {calls, fetch} = drive("3", () => json({id: "file", version: "4", sha256Checksum: digest}));
  const result = await load("google-drive", fetch)({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", file: syncFile("my edit")});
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
  assert.equal(await run({op: "write", root: "folder", path: "a.md", accessToken: "token", version: "3", file: syncFile("0123456789")}), "4");
  const [start, put] = calls.filter(c => c.url.includes("/upload/"));
  assert.match(start.url, /\/files\/file\?uploadType=resumable/);
  assert.equal(start.options.headers["If-Match"], '"e3"');
  assert.equal(start.options.headers["X-Upload-Content-Length"], "10");
  assert.equal(put.options.method, "PUT");
  assert.equal(put.options.headers["Content-Range"], "bytes 0-9/10");
  assert.equal(sent(put.options.body), "0123456789");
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
    calls.push({method: url.split("/2/")[1], args: JSON.parse(options.headers["Dropbox-API-Arg"]), body: sent(options.body)});
    return url.endsWith("start") ? json({session_id: "s"}) : url.endsWith("finish") ? json({rev: "new"}) : json(null);
  }, {CHUNK: 3});
  assert.equal(await run({op: "write", root: "/Notes", path: "big.bin", accessToken: "token", file: syncFile("abcdefgh"), version: "old"}), "new");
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

const plain = (value) => JSON.parse(JSON.stringify(value));
test("Dropbox change feed: a recursive cursor, root-relative paths, reset on expiry", async () => {
  let reset = false;
  const calls = [];
  const run = load("dropbox", async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push([url.split("/2/")[1], body]);
    if (url.endsWith("get_latest_cursor")) return json({cursor: "latest"});
    if (reset) return json({error_summary: "reset/..."}, 409);
    if (body.cursor === "c1") return json({has_more: true, cursor: "c2", entries: [
      {".tag": "file", path_lower: "/notes/a.md", path_display: "/Notes/a.md"},
      {".tag": "folder", path_lower: "/notes/sub", path_display: "/Notes/Sub"},
    ]});
    return json({has_more: false, cursor: "c3", entries: [
      {".tag": "deleted", path_lower: "/notes/sub/old.md", path_display: "/Notes/Sub/old.md"},
      {".tag": "folder", path_lower: "/notes", path_display: "/Notes"},
    ]});
  });
  assert.deepEqual(plain(await run({op: "changes", root: "/Notes", cursor: null, accessToken: "t"})), {cursor: "latest", changes: []});
  assert.deepEqual(calls[0][1], {path: "/Notes", recursive: true, include_deleted: true});
  assert.deepEqual(plain(await run({op: "changes", root: "/Notes", cursor: "c1", accessToken: "t"})), {cursor: "c3", changes: [
    {path: "a.md", directory: false}, {path: "Sub", directory: true}, {path: "Sub/old.md", directory: false},
  ]});
  reset = true;
  assert.deepEqual(plain(await run({op: "changes", root: "/Notes", cursor: "c3", accessToken: "t"})), {cursor: "latest", changes: null});
});
test("Google Drive change feed keeps changes under the root", async () => {
  const folders = {
    sub: {id: "sub", name: "sub", parents: ["folder"]},
    folder: {id: "folder", name: "Notes", parents: ["mydrive"]},
    other: {id: "other", name: "Other", parents: ["mydrive"]},
    mydrive: {id: "mydrive", name: "My Drive"},
  };
  let pages = {
    t1: {nextPageToken: "t2", changes: [
      {fileId: "f1", file: {name: "a.md", mimeType: "text/plain", parents: ["sub"]}},
      {fileId: "f2", file: {name: "x.md", mimeType: "text/plain", parents: ["other"]}},
    ]},
    t2: {newStartPageToken: "t3", changes: [
      {fileId: "folder", file: {name: "Notes", mimeType: "application/vnd.google-apps.folder", parents: ["mydrive"]}},
      {fileId: "sub", file: {name: "sub", mimeType: "application/vnd.google-apps.folder", parents: ["folder"]}},
    ]},
  };
  const run = load("google-drive", async (url) => {
    if (url.endsWith("/startPageToken")) return json({startPageToken: "start"});
    if (url.includes("/changes?")) {
      const page = pages[new URL(url).searchParams.get("pageToken")];
      return page ? json(page) : json({error: {errors: [{reason: "invalid"}]}}, 400);
    }
    const id = decodeURIComponent(new URL(url).pathname.split("/").pop());
    return folders[id] ? json(folders[id]) : json({error: {}}, 404);
  });
  assert.deepEqual(plain(await run({op: "changes", root: "folder", cursor: null, accessToken: "t"})), {cursor: "start", changes: []});
  assert.deepEqual(plain(await run({op: "changes", root: "folder", cursor: "t1", accessToken: "t"})), {cursor: "t3", changes: [
    {path: "sub/a.md", directory: false}, {path: "sub", directory: true},
  ]});
  // An expired token, or a deletion whose old path is unknown: rescan.
  assert.deepEqual(plain(await run({op: "changes", root: "folder", cursor: "gone", accessToken: "t"})), {cursor: "start", changes: null});
  pages = {t1: {newStartPageToken: "t2", changes: [{fileId: "f9", removed: true}]}};
  assert.deepEqual(plain(await run({op: "changes", root: "folder", cursor: "t1", accessToken: "t"})), {cursor: "start", changes: null});
});
test("Google Drive change feed fails rather than skip a change it cannot place", async () => {
  const run = load("google-drive", async (url) => url.includes("/changes?")
    ? json({newStartPageToken: "t2", changes: [{fileId: "f1", file: {name: "a.md", mimeType: "text/plain", parents: ["p"]}}]})
    : json({error: {errors: [{reason: "userRateLimitExceeded"}]}}, 403));
  const result = await run({op: "changes", root: "folder", cursor: "t1", accessToken: "t"});
  assert.equal(result.error.status, 429);
});

test("Dropbox downloads to disk through the host, resuming by revision", async () => {
  const calls = [];
  const run = load("dropbox", async (url, options) => {
    calls.push(options);
    return stored("content", {headers: {"dropbox-api-result": JSON.stringify({rev: "r1"})}});
  });
  const result = await run({op: "read", root: "/Notes", path: "Big.bin", accessToken: "t"});
  assert.deepEqual(plain(result), {file: {hash: sha("content"), size: 7}, version: "r1"});
  assert.deepEqual(plain(calls[0].saveTo), {key: "/notes/big.bin", validatorHeader: "dropbox-api-result"});
});
test("Dropbox uploads a small file in one request from disk", async () => {
  const calls = [];
  const run = load("dropbox", async (url, options) => {calls.push(options); return json({rev: "new"});});
  await run({op: "write", root: "/Notes", path: "a.md", accessToken: "t", file: syncFile("hello"), version: null});
  assert.equal(sent(calls[0].body), "hello");
});
test("Google Drive resumes a resumable upload from Drive's Range", async () => {
  const content = "0123456789";
  const session = "https://www.googleapis.com/upload/drive/v3/files?upload_id=xyz";
  const puts = [];
  const {fetch} = drive("3", (url, options) => {
    if (url !== session) return new Response(null, {status: 200, headers: {location: session}});
    puts.push([options.headers["Content-Range"], sent(options.body)]);
    // Drive kept only part of what was sent.
    if (puts.length === 1) return new Response(null, {status: 308, headers: {range: "bytes=0-3"}});
    if (puts.length === 2) return new Response(null, {status: 308, headers: {range: "bytes=0-5"}});
    return json({id: "file", version: "4", sha256Checksum: sha(content)});
  });
  const run = load("google-drive", fetch, {SIMPLE_UPLOAD_LIMIT: 2});
  assert.equal(await run({op: "write", root: "folder", path: "a.md", accessToken: "t", version: "3", file: syncFile(content)}), "4");
  assert.deepEqual(puts, [["bytes 0-9/10", "0123456789"], ["bytes 4-9/10", "456789"], ["bytes 6-9/10", "6789"]]);
});
test("Google Drive creates new files through a resumable session", async () => {
  const session = "https://www.googleapis.com/upload/drive/v3/files?upload_id=new";
  const uploads = [];
  const run = load("google-drive", async (url, options) => {
    if (url.includes("?q=")) return json({files: []});
    if (url.includes("/upload/")) {
      uploads.push({url, options});
      return url === session
        ? json({id: "new", version: "1", sha256Checksum: sha("hi")})
        : new Response(null, {status: 200, headers: {location: session}});
    }
    return json({id: "folder", name: "Notes", mimeType: "application/vnd.google-apps.folder"});
  });
  assert.equal(await run({op: "write", root: "folder", path: "a.md", accessToken: "t", version: null, file: syncFile("hi")}), "1");
  assert.match(uploads[0].url, /\?uploadType=resumable/);
  assert.deepEqual(JSON.parse(uploads[0].options.body), {name: "a.md", parents: ["folder"]});
  assert.equal(sent(uploads[1].options.body), "hi");
});
test("Google Drive downloads to disk through the host under the version's ETag", async () => {
  const {fetch} = drive("3", () => {throw Error("no upload");});
  let media;
  const run = load("google-drive", async (url, options) => {
    if (!url.includes("alt=media")) return fetch(url, options);
    media = options;
    return stored("abcdefg");
  });
  const result = await run({op: "read", root: "folder", path: "a.md", accessToken: "t"});
  assert.deepEqual(plain(result), {file: {hash: sha("abcdefg"), size: 7}, version: "3"});
  assert.equal(media.headers["If-Match"], '"e3"');
  assert.deepEqual(plain(media.saveTo), {key: "file\n3", validatorHeader: "etag"});
});

test("Dropbox long poll sends only the cursor and reports backoff", async () => {
  const calls = [];
  const run = load("dropbox", async (url, options) => {
    calls.push({url, options});
    return json({changes: true, backoff: 3});
  });
  assert.deepEqual(plain(await run({op: "wait", root: "/Notes", cursor: "c1", accessToken: "t"})), {changed: true, backoff: 3000});
  assert.equal(calls[0].url, "https://notify.dropboxapi.com/2/files/list_folder/longpoll");
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.deepEqual(JSON.parse(calls[0].options.body), {cursor: "c1", timeout: 25});
});
