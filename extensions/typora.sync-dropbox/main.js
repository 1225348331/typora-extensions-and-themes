// files/upload takes up to 150 MB; larger files go through an upload session
// in chunks (a multiple of 4 MB). File bodies stream between Dropbox and disk
// through the host: `file.slice()` and `saveTo`.
const CHUNK = 128 * 1024 * 1024;
const TIMEOUT = 120_000;
typora.sync.registerProvider("dropbox", async (request) => {
  const { op, root, path = "", accessToken, file, version } = request;
  const target = root.replace(/\/$/, "") + (path ? "/" + path : "") || "";
  async function call(method, args, content, extra = {}, init = {}) {
    const headers = { Authorization: `Bearer ${accessToken}`, ...extra };
    let body,
      host = "https://api.dropboxapi.com/2/";
    if (content !== undefined) {
      host = "https://content.dropboxapi.com/2/";
      headers["Dropbox-API-Arg"] = JSON.stringify(args).replace(
        /[\u007f-\uffff]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      );
      if (content !== null) {
        headers["Content-Type"] = "application/octet-stream";
        body = content;
      }
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(args);
    }
    const response = await typora.net.fetch(host + method, {
      method: "POST",
      headers,
      body,
      timeoutMs: TIMEOUT,
      ...init,
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw {
        status: response.status,
        message: error.error_summary ?? "Dropbox request failed",
        retryAfter: Number(response.headers.get("retry-after") || 0) * 1000,
      };
    }
    if (method === "files/download") return response;
    return response.json();
  }
  /** Stored by the host; a partial download resumes while the revision holds. */
  async function download() {
    const response = await call("files/download", { path: target }, null, {}, {
      saveTo: { key: target.toLowerCase(), validatorHeader: "dropbox-api-result" },
    });
    if (!response.file) throw { status: 502, message: "Dropbox download was not stored" };
    return {
      file: response.file,
      version: JSON.parse(response.headers.get("dropbox-api-result")).rev,
    };
  }
  const metadata = async () => {
    try {
      return await call("files/get_metadata", { path: target });
    } catch (e) {
      if (e.status === 409 && e.message.startsWith("path/not_found"))
        return null;
      throw e;
    }
  };
  try {
    if (op === "identify") {
      const user = await call("users/get_current_account", null);
      const folder = root ? await metadata() : { id: "root", ".tag": "folder" };
      if (!folder || folder[".tag"] !== "folder")
        throw { status: 400, message: "Select an existing Dropbox folder" };
      return user.account_id + ":" + folder.id;
    }
    if (op === "wait") {
      // Long poll: no access token, only the cursor. Dropbox adds up to 90 s
      // of jitter to `timeout`, which must stay inside net.fetch's 120 s.
      const response = await typora.net.fetch(
        "https://notify.dropboxapi.com/2/files/list_folder/longpoll",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cursor: request.cursor, timeout: 25 }),
          timeoutMs: TIMEOUT,
        },
      );
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw {
          status: response.status,
          message: error.error_summary ?? "Dropbox long poll failed",
          retryAfter: Number(response.headers.get("retry-after") || 0) * 1000,
        };
      }
      const result = await response.json();
      return { changed: result.changes === true, backoff: (result.backoff ?? 0) * 1000 };
    }
    if (op === "changes") {
      // A recursive cursor over the root; deletions included.
      const latest = async () =>
        (
          await call("files/list_folder/get_latest_cursor", {
            path: root.replace(/\/$/, ""),
            recursive: true,
            include_deleted: true,
          })
        ).cursor;
      if (!request.cursor) return { cursor: await latest(), changes: [] };
      const prefix = root.replace(/\/$/, "").toLowerCase() + "/";
      const changes = [];
      let page;
      try {
        page = await call("files/list_folder/continue", { cursor: request.cursor });
      } catch (e) {
        // An expired cursor: the host rescans and starts a new one.
        if (e.status === 409 && e.message.startsWith("reset"))
          return { cursor: await latest(), changes: null };
        throw e;
      }
      while (true) {
        for (const entry of page.entries) {
          const lower = entry.path_lower ?? "";
          if (!lower.startsWith(prefix)) continue; // the root itself
          const display = entry.path_display ?? lower;
          changes.push({
            path: display.slice(prefix.length),
            directory: entry[".tag"] === "folder",
          });
        }
        if (!page.has_more) return { cursor: page.cursor, changes };
        page = await call("files/list_folder/continue", { cursor: page.cursor });
      }
    }
    if (op === "stat") {
      if (!target) return {path, id: "root", directory: true, version: ""};
      const file = await metadata();
      return (
        file && {
          path,
          id: file.id,
          directory: file[".tag"] === "folder",
          version: file.rev ?? "",
        }
      );
    }
    if (op === "list") {
      const all = [];
      let page = await call("files/list_folder", {
        path: target,
        recursive: false,
        include_deleted: false,
      });
      while (true) {
        all.push(
          ...page.entries.map((f) => ({
            path: [path, f.name].filter(Boolean).join("/"),
            directory: f[".tag"] === "folder",
            version: f.rev ?? "",
            id: f.id,
          })),
        );
        if (!page.has_more) return all;
        page = await call("files/list_folder/continue", {
          cursor: page.cursor,
        });
      }
    }
    if (op === "read") return await download();
    if (op === "write") {
      const commit = {
        path: target,
        mode: version ? { ".tag": "update", update: version } : { ".tag": "add" },
        autorename: false,
        strict_conflict: true,
        mute: true,
      };
      if (file.size <= CHUNK)
        return (await call("files/upload", commit, file.slice())).rev;
      // The commit's mode is checked at finish, so a session keeps the same
      // conditional write as a single upload.
      const { session_id } = await call(
        "files/upload_session/start",
        { close: false },
        file.slice(0, CHUNK),
      );
      let offset = CHUNK;
      for (; file.size - offset > CHUNK; offset += CHUNK)
        await call(
          "files/upload_session/append_v2",
          { cursor: { session_id, offset }, close: false },
          file.slice(offset, offset + CHUNK),
        );
      return (
        await call(
          "files/upload_session/finish",
          { cursor: { session_id, offset }, commit },
          file.slice(offset),
        )
      ).rev;
    }
    if (op === "remove") {
      await call("files/delete_v2", { path: target, parent_rev: version });
      return null;
    }
    if (op === "mkdir") {
      const file = await metadata();
      if (file?.[".tag"] === "folder") return null;
      await call("files/create_folder_v2", { path: target, autorename: false });
      return null;
    }
    throw { status: 400, message: "Unknown sync operation" };
  } catch (error) {
    return {
      error: {
        status: error.status ?? 500,
        message: error.message ?? String(error),
        retryAfter: error.retryAfter ?? 0,
      },
    };
  }
});
