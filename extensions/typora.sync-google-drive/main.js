const folderMime = "application/vnd.google-apps.folder";
const api = "https://www.googleapis.com/drive/v3/files";
const uploads = "https://www.googleapis.com/upload/drive/v3/files";
const fields = "id,name,mimeType,version,parents,sha256Checksum";
// Media uploads are meant for files up to 5 MB; larger ones, and every new
// file (its name goes with it), use a resumable session. File bodies stream
// between Drive and disk through the host: `file.slice()` and `saveTo`.
const SIMPLE_UPLOAD_LIMIT = 5 * 1024 * 1024;
const TIMEOUT = 120_000;
/**
 * Path → { id, mimeType, parent } learned from listings. A worker serves one
 * sync pass, so this only saves re-walking the tree within a pass. Every
 * entry is re-checked against the file's name and parent before use.
 */
const known = new Map();
const forget = (root, path) => {
  for (const key of known.keys())
    if (key === root + "\n" + path || key.startsWith(root + "\n" + (path ? path + "/" : "")))
      known.delete(key);
};
const actions = {
  identify: "open the remote folder",
  list: "list",
  stat: "check",
  read: "download",
  write: "upload",
  mkdir: "create the folder",
  remove: "delete",
};
// Drive's `reason` codes, as a sentence a user can act on.
const hints = {
  storageQuotaExceeded: "Your Google Drive storage is full.",
  insufficientFilePermissions: "Your account can't change this file.",
  insufficientPermissions:
    "Typora wasn't granted access to Google Drive. Sign in again and allow access.",
  accessNotConfigured:
    "The Google Drive API isn't enabled in the OAuth client's Cloud project.",
  SERVICE_DISABLED:
    "The Google Drive API isn't enabled in the OAuth client's Cloud project.",
  appNotAuthorizedToFile: "This OAuth client isn't allowed to open the file.",
  domainPolicy: "Your organization doesn't allow this app to use Google Drive.",
  notFound: "It no longer exists on Google Drive.",
  conditionNotMet: "It changed on Google Drive since the last sync.",
  rateLimitExceeded: "Google Drive is limiting requests. Typora will retry.",
  userRateLimitExceeded: "Google Drive is limiting requests. Typora will retry.",
  dailyLimitExceeded:
    "The OAuth client used up today's Google Drive quota. Typora will retry.",
  uploadTooLarge: "It's larger than Google Drive accepts for this upload.",
};
// Google answers rate limits with 403, which would otherwise read as an
// authorization failure and stop syncing until the user signs in again.
const rateLimits = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
]);
typora.sync.registerProvider("google-drive", async (request) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(request);
    } catch (error) {
      // A cached id went stale (moved, renamed or deleted elsewhere): walk
      // the tree again once before reporting it.
      if (error?.stale && attempt === 0) {
        known.clear();
        continue;
      }
      return {
        error: {
          status: error?.stale ? 412 : (error?.status ?? 500),
          message: error?.message ?? String(error),
          retryAfter: error?.retryAfter ?? 0,
        },
      };
    }
  }
});
async function run({ op, root, path = "", file: upload, version, cursor, accessToken }) {
  const key = (relative) => root + "\n" + relative;
  /** `accept`: non-2xx statuses that are answers, not failures. */
  async function request(url, method = "GET", headers = {}, body, accept = [], init = {}) {
    const result = await typora.net.fetch(url, {
      method,
      headers: { Authorization: `Bearer ${accessToken}`, ...headers },
      body,
      timeoutMs: TIMEOUT,
      ...init,
    });
    if (!result.ok && !accept.includes(result.status)) {
      const detail = await result
        .json()
        .then((body) => body?.error ?? {})
        .catch(() => ({}));
      const reason = detail.errors?.[0]?.reason ?? detail.status ?? "";
      const why =
        hints[reason] ??
        (result.status === 413 ? hints.uploadTooLarge : detail.message) ??
        `HTTP ${result.status}`;
      throw {
        status: rateLimits.has(reason) ? 429 : result.status,
        message: `Google Drive couldn't ${actions[op] ?? op} “${path || "/"}”: ${why}${reason ? ` (${reason})` : ""}`,
        retryAfter: Number(result.headers.get("retry-after") || 0) * 1000,
      };
    }
    return result;
  }
  /** Lists a folder and remembers where each child lives. */
  async function list(parent, parentPath) {
    let pageToken = "",
      all = [];
    do {
      const query = new URLSearchParams({
        q: `'${parent.replace(/'/g, "\\'")}' in parents and trashed = false`,
        fields: "nextPageToken,files(id,name,mimeType,version)",
        pageSize: "1000",
        ...(pageToken ? { pageToken } : {}),
      });
      const page = await (await request(api + "?" + query)).json();
      all.push(...page.files);
      pageToken = page.nextPageToken ?? "";
    } while (pageToken);
    const names = new Set();
    for (const file of all) {
      if (names.has(file.name))
        throw {
          status: 409,
          message:
            "Duplicate Google Drive names: resolve duplicates before syncing.",
        };
      names.add(file.name);
    }
    for (const file of all)
      known.set(key([parentPath, file.name].filter(Boolean).join("/")), {
        id: file.id,
        mimeType: file.mimeType,
        parent,
      });
    return all;
  }
  async function locate(relative) {
    let file = { id: root, mimeType: folderMime };
    let prefix = "";
    for (const part of relative.split("/").filter(Boolean)) {
      const next = [prefix, part].filter(Boolean).join("/");
      if (!known.has(key(next))) await list(file.id, prefix);
      file = known.get(key(next));
      if (!file) return null;
      prefix = next;
    }
    return file;
  }
  /** Fresh metadata plus the ETag that conditional requests send. */
  async function metadata(file, relative = path) {
    const response = await request(
      api + "/" + encodeURIComponent(file.id) + "?fields=" + fields,
    ).catch((error) => {
      throw file.parent && error?.status === 404
        ? { stale: true, message: error.message }
        : error;
    });
    const meta = await response.json();
    if (
      file.parent &&
      (meta.name !== relative.split("/").pop() || !meta.parents?.includes(file.parent))
    )
      throw { stale: true, message: "Remote file moved during sync" };
    return { meta, etag: response.headers.get("etag") };
  }
  /** Checks `expected` is still current and returns the ETag to send. */
  async function current(file, expected) {
    const { meta, etag } = await metadata(file);
    if (meta.version !== expected)
      throw { status: 412, message: "Remote changed since the last sync" };
    if (!etag)
      throw {
        status: 400,
        message: "Google Drive omitted ETag; safe conditional sync is unavailable",
      };
    return etag;
  }
  /** Uploads the sync file, creating it under `parent` when `id` is null. */
  async function send(id, parent, name, file, etag) {
    const query = "&fields=" + fields;
    const conditional = etag ? { "If-Match": etag } : {};
    if (id && file.size <= SIMPLE_UPLOAD_LIMIT)
      return (
        await request(
          uploads + "/" + encodeURIComponent(id) + "?uploadType=media" + query,
          "PATCH",
          { ...conditional, "Content-Type": "application/octet-stream" },
          file.slice(),
        )
      ).json();
    const session = await request(
      id
        ? uploads + "/" + encodeURIComponent(id) + "?uploadType=resumable" + query
        : uploads + "?uploadType=resumable" + query,
      id ? "PATCH" : "POST",
      {
        ...conditional,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/octet-stream",
        "X-Upload-Content-Length": String(file.size),
      },
      JSON.stringify(id ? {} : { name, parents: [parent] }),
    );
    const location = session.headers.get("location");
    if (!location?.startsWith(uploads))
      throw { status: 500, message: "Google Drive returned no upload session" };
    // One PUT sends the rest; 308 means Drive kept only part, named by Range.
    for (let offset = 0; ; ) {
      const response = await request(
        location,
        "PUT",
        {
          "Content-Type": "application/octet-stream",
          "Content-Range": file.size ? `bytes ${offset}-${file.size - 1}/${file.size}` : "bytes */0",
        },
        file.slice(offset),
        [308],
      );
      if (response.status !== 308) return response.json();
      const received = /bytes=0-(\d+)/.exec(response.headers.get("range") ?? "");
      const next = received ? Number(received[1]) + 1 : 0;
      if (next <= offset)
        throw { status: 502, message: "Google Drive did not accept the upload" };
      offset = next;
    }
  }
  /**
   * The version our bytes landed as. A checksum other than the host's hash of
   * the file means another writer got in after us; without one, download the
   * stored file and compare its hash instead.
   */
  async function landed(result, file) {
    let meta = result;
    if (!meta.sha256Checksum || !meta.version)
      meta = (await metadata({ id: result.id })).meta;
    if (meta.sha256Checksum) {
      if (meta.sha256Checksum !== file.hash)
        throw { status: 412, message: "Remote changed after upload" };
      return meta.version;
    }
    const stored = await request(
      api + "/" + encodeURIComponent(result.id) + "?alt=media",
      "GET", {}, undefined, [], { saveTo: { key: "" } },
    );
    const after = (await metadata({ id: result.id })).meta;
    if (after.version !== meta.version || stored.file?.hash !== file.hash)
      throw { status: 412, message: "Remote changed after upload" };
    return meta.version;
  }

  if (op === "changes") {
    const changesApi = "https://www.googleapis.com/drive/v3/changes";
    const latest = async () =>
      (await (await request(changesApi + "/startPageToken")).json()).startPageToken;
    if (!cursor) return { cursor: await latest(), changes: [] };
    // The feed covers the whole Drive: keep what sits under the root, found
    // by walking parents (cached for this call).
    const folders = new Map([[root, ""]]);
    async function under(id) {
      if (folders.has(id)) return folders.get(id);
      let meta = null;
      try {
        meta = await (
          await request(api + "/" + encodeURIComponent(id) + "?fields=id,name,parents,trashed")
        ).json();
      } catch (e) {
        // Only "not found" means "not ours"; anything else must not let the
        // cursor move past a change we could not place.
        if (e?.status !== 404) throw e;
      }
      const above =
        meta && !meta.trashed && meta.parents?.length === 1 ? await under(meta.parents[0]) : null;
      const found = above === null ? null : [above, meta.name].filter(Boolean).join("/");
      folders.set(id, found);
      return found;
    }
    const changes = [];
    let pageToken = cursor;
    while (true) {
      let page;
      try {
        page = await (
          await request(
            changesApi +
              "?" +
              new URLSearchParams({
                pageToken,
                pageSize: "1000",
                includeRemoved: "true",
                spaces: "drive",
                fields:
                  "nextPageToken,newStartPageToken,changes(fileId,removed,file(name,mimeType,parents,trashed))",
              }),
          )
        ).json();
      } catch (e) {
        // A token Drive no longer accepts: rescan from a new one.
        if (e?.status === 400 || e?.status === 404) return { cursor: await latest(), changes: null };
        throw e;
      }
      for (const change of page.changes ?? []) {
        if (change.fileId === root) continue;
        // Deleted for good, or no longer visible: where it was is unknown,
        // so only a rescan can tell whether it was ours.
        if (change.removed || !change.file) return { cursor: await latest(), changes: null };
        const parents = change.file.parents ?? [];
        const parent = parents.length === 1 ? await under(parents[0]) : null;
        if (parent === null) continue;
        changes.push({
          path: [parent, change.file.name].filter(Boolean).join("/"),
          directory: change.file.mimeType === folderMime,
        });
      }
      if (page.newStartPageToken) return { cursor: page.newStartPageToken, changes };
      pageToken = page.nextPageToken;
    }
  }
  if (op === "identify") {
    const { meta } = await metadata({ id: root });
    if (meta.mimeType !== folderMime)
      throw {
        status: 400,
        message: "Remote Folder must be a Google Drive folder ID",
      };
    return "google-drive:" + meta.id;
  }
  const file = await locate(path);
  if (op === "stat") {
    if (!file) return null;
    const { meta } = await metadata(file);
    return {
      path,
      id: file.id,
      directory: meta.mimeType === folderMime,
      version: meta.version,
    };
  }
  if (op === "list") {
    if (!file) throw { status: 404, message: "Remote folder missing" };
    return (await list(file.id, path)).map((f) => ({
      path: [path, f.name].filter(Boolean).join("/"),
      id: f.id,
      directory: f.mimeType === folderMime,
      version: f.mimeType === folderMime ? "" : f.version,
    }));
  }
  if (op === "read") {
    if (!file) throw { status: 404, message: "Remote file missing" };
    if (file.mimeType.startsWith("application/vnd.google-apps."))
      throw {
        status: 400,
        message:
          "Google Docs must be exported to ordinary files before syncing",
      };
    const before = await metadata(file);
    if (!before.etag)
      throw {
        status: 400,
        message:
          "Google Drive omitted ETag; safe conditional sync is unavailable",
      };
    // Stored by the host; a partial download resumes under this version only.
    const body = await request(
      api + "/" + encodeURIComponent(file.id) + "?alt=media",
      "GET",
      { "If-Match": before.etag },
      undefined,
      [],
      { saveTo: { key: file.id + "\n" + before.meta.version, validatorHeader: "etag" } },
    );
    const after = await metadata(file);
    if (before.meta.version !== after.meta.version || !body.file)
      throw { status: 412, message: "Remote changed during download" };
    return { file: body.file, version: before.meta.version };
  }
  if (op === "mkdir" && file?.mimeType === folderMime) return null;
  if (op === "remove") {
    if (!file) throw { status: 412, message: "File already removed" };
    const etag = await current(file, version);
    await request(api + "/" + encodeURIComponent(file.id), "DELETE", {
      "If-Match": etag,
    });
    forget(root, path);
    return null;
  }
  if (op === "write" && version) {
    if (!file) throw { status: 412, message: "File removed" };
    const etag = await current(file, version);
    return await landed(await send(file.id, null, null, upload, etag), upload);
  }
  if (file) throw { status: 409, message: "File already exists" };
  const parts = path.split("/"),
    name = parts.pop(),
    parentPath = parts.join("/"),
    parent = await locate(parentPath);
  if (!parent) throw { status: 404, message: "Parent folder missing" };
  let created;
  if (op === "mkdir")
    created = await (
      await request(
        api + "?fields=" + fields,
        "POST",
        { "Content-Type": "application/json" },
        JSON.stringify({
          name,
          parents: [parent.id],
          mimeType: folderMime,
        }),
      )
    ).json();
  else if (op === "write") {
    created = await send(null, parent.id, name, upload, null);
  } else throw { status: 400, message: "Unknown operation" };
  // Drive allows duplicate names: detect concurrent creates and preserve both, never pick a winner.
  await list(parent.id, parentPath);
  return op === "mkdir" ? null : await landed(created, upload);
}
