// page-edits for a Vite site: injects the comment box into every page the dev server serves and
// keeps the notes it sends in the site's inbox. Development only — `apply: "serve"` keeps it out of
// every build.
//
// The notes are instructions a session will act on, so only this machine may send them: requests
// from another address are refused even when the dev server listens on the network; the request
// must be addressed to a local name and, from a browser, come from that same origin, so a site
// that points its own name at this machine (DNS rebinding) is refused; and a custom header blocks
// a page from another origin posting through the browser.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendPictureMissing, changePaths, MAX_PICTURE_BYTES, pageView, pendingPictures, pictureFile, writeKept,
} from "./change-store.mjs";
import { appendNote, appendState, defaultInbox, INBOX_FOLDER, readNotes } from "./store.mjs";

const BASE = "/__page-edits";
const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = join(HERE, "client.js");
// The page's other modules, served as they are: the change view and the record it reads.
const MODULES = { "change-view.js": join(HERE, "change-view.js"), "changes.mjs": join(HERE, "changes.mjs") };
// A picture of a spot is the page's own markup drawn into an SVG. Shown through <img> it runs
// nothing; opened directly, this policy still lets it run nothing and load nothing.
const PICTURE_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const MAX_BODY_BYTES = 32 * 1024;
const LIMITS = { page: 2_000, selected: 4_000, before: 400, after: 400, comment: 4_000, clientId: 100, site: 200 };

const isLoopback = (address = "") =>
  address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";

function isLocalHostHeader(host = "") {
  const name = host.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1").toLowerCase();
  return name === "localhost" || name === "127.0.0.1" || name === "::1" || name.endsWith(".localhost");
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // not a cross-site browser request
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function send(res, status, body, type = "application/json") {
  res.statusCode = status;
  res.setHeader("Content-Type", `${type}; charset=utf-8`);
  res.setHeader("Cache-Control", "no-store");
  res.end(type === "application/json" ? JSON.stringify(body) : body);
}

// `drain`: past the limit, read the rest without keeping it and refuse at the end, so the page gets
// an answer instead of a dropped connection (pictures; only this machine can send one).
function readBody(req, limit = MAX_BODY_BYTES, { drain = false } = {}) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
      else if (!drain) {
        reject(new Error("too large"));
        req.destroy();
      }
    });
    req.on("end", () => (size > limit ? reject(new Error("too large")) : resolveBody(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

function validNote(body) {
  if (!body || typeof body !== "object") return null;
  const note = {};
  for (const [key, max] of Object.entries(LIMITS)) {
    const value = body[key] ?? "";
    if (typeof value !== "string" || value.length > max) return null;
    note[key] = value;
  }
  if (!note.selected.trim() || !note.comment.trim() || !note.page.startsWith("/")) return null;
  if (/[\u0000-\u001f\u007f]/.test(note.page + note.site + note.clientId)) return null;
  return note;
}

// A site name keys the page's outbox and names the site in the dev server's log.
const SITE_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

// A connect-style handler, so the same code serves Vite's dev server and the tests. `site` keys
// the page's outbox; a note from another site's outbox (another dev server once on this port) is
// refused rather than filed here.
export function createHandler({ root, storeFile, site = basename(storeFile, ".jsonl") }) {
  const hidden = inboxPaths(root, storeFile);
  const record = changePaths(storeFile);
  return async function pageEdits(req, res, next) {
    const url = (req.url ?? "").split("?")[0];
    // An inbox inside the site would otherwise be served as a plain file, to any address.
    if (hidden.some((path) => servedPath(url).includes(path))) return send(res, 404, { error: "not found" });
    if (!url.startsWith(BASE)) return next?.();
    if (!isLoopback(req.socket?.remoteAddress) || !isLocalHostHeader(req.headers?.host) || !sameOrigin(req)) {
      return send(res, 403, { error: "this machine only" });
    }

    if (req.method === "GET" && url === `${BASE}/client.js`) {
      return send(res, 200, `const PAGE_EDITS_SITE = ${JSON.stringify(site)};\n${readFileSync(CLIENT, "utf8")}`, "text/javascript");
    }
    const name = url.startsWith(`${BASE}/`) ? url.slice(BASE.length + 1) : "";
    const module = Object.hasOwn(MODULES, name) && MODULES[name];
    if (req.method === "GET" && module) return send(res, 200, readFileSync(module, "utf8"), "text/javascript");
    if (req.method === "GET" && url === `${BASE}/changes`) return send(res, 200, pageView(record));
    const before = url.match(/^\/__page-edits\/before\/(before-[a-z0-9]{1,40})\.svg$/);
    if (req.method === "GET" && before) {
      const file = pictureFile(record, before[1]);
      if (!existsSync(file)) return send(res, 404, { error: "not found" });
      res.setHeader("Content-Security-Policy", PICTURE_POLICY);
      res.setHeader("X-Content-Type-Options", "nosniff");
      return send(res, 200, readFileSync(file, "utf8"), "image/svg+xml");
    }
    const picture = url.match(/^\/__page-edits\/pictures\/(before-[a-z0-9]{1,40})(\/missing)?$/);
    if (req.method === "POST" && picture) {
      if (req.headers["x-page-edits"] !== "1") return send(res, 403, { error: "missing header" });
      const [, id, missing] = picture;
      // Only a picture the session asked for, once: the page can never write any other file.
      if (!pendingPictures(record).some((p) => p.id === id)) return send(res, 409, { error: "no picture asked for" });
      if (missing) {
        appendPictureMissing(record, id);
        return send(res, 200, { id, missing: true });
      }
      let svg;
      try {
        svg = await readBody(req, MAX_PICTURE_BYTES, { drain: true });
      } catch {
        return send(res, 413, { error: "picture too large" });
      }
      if (!/^<svg[\s>]/.test(svg) || !svg.trimEnd().endsWith("</svg>")) return send(res, 400, { error: "not a picture" });
      writeKept(record, pictureFile(record, id), svg);
      return send(res, 201, { id, picture: `${id}.svg` });
    }
    if (req.method === "GET" && url === `${BASE}/notes`) {
      const notes = readNotes(storeFile).map(({ id, uid, at, page, selected, comment, state, result }) => ({
        id, uid, at, page, selected, comment, state, result,
      }));
      return send(res, 200, { notes });
    }
    const clear = url.match(/^\/__page-edits\/notes\/([1-9]\d*)\/clear$/);
    if (req.method === "POST" && clear) {
      if (req.headers["x-page-edits"] !== "1") return send(res, 403, { error: "missing header" });
      let body;
      try { body = JSON.parse(await readBody(req)); }
      catch { return send(res, 400, { error: "unreadable request" }); }
      if (typeof body?.identity !== "string" || !body.identity || body.identity.length > 200) return send(res, 400, { error: "missing note identity" });
      try {
        appendState(storeFile, Number(clear[1]), "cancelled", { message: "Cleared without applying" }, new Date(), body.identity);
        return send(res, 200, { id: Number(clear[1]), state: "cancelled" });
      } catch (error) {
        if (String(error.message).startsWith("page-edits:")) return send(res, 409, { error: error.message });
        return send(res, 500, { error: "Could not save the change; the note has not been confirmed cleared" });
      }
    }
    if (req.method === "POST" && url === `${BASE}/notes`) {
      if (req.headers["x-page-edits"] !== "1") return send(res, 403, { error: "missing header" });
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { error: "unreadable note" });
      }
      const fields = validNote(body);
      if (!fields || (fields.site && fields.site !== site)) return send(res, 400, { error: "invalid note" });
      const note = appendNote(storeFile, { ...fields, root });
      return send(res, 201, { id: note.id, state: note.state });
    }
    return send(res, 404, { error: "not found" });
  };
}

// The URL paths (lower-cased) under which a dev server could serve the inbox: by its place in the
// site (after any `base`), and by Vite's /@fs/ route to any file. Its whole folder when that folder
// is the inbox's own.
function inboxPaths(root, storeFile) {
  const own = basename(dirname(storeFile)) === INBOX_FOLDER;
  const record = changePaths(storeFile);
  const targets = own
    ? [`${dirname(storeFile)}${sep}`]
    : [storeFile, record.changes, `${record.before}${sep}`, `${record.rounds}${sep}`, `${record.kept}${sep}`];
  const paths = [];
  for (const target of targets) {
    paths.push(`/@fs${target.split(sep).join("/")}`);
    const inside = relative(root, target);
    if (!inside.startsWith("..") && !isAbsolute(inside)) paths.push(`/${inside.split(sep).join("/")}${target.endsWith(sep) ? "/" : ""}`);
  }
  return paths.map((path) => path.toLowerCase());
}

function servedPath(url) {
  let path = url;
  try {
    path = decodeURIComponent(url);
  } catch {
    // A malformed escape is left as it came; it matches nothing below.
  }
  return posix.normalize(path.replace(/\\/g, "/")).toLowerCase();
}

// The page's outbox is keyed by the site's name and folder, so two sites with the same folder name
// served on one port never share unsent notes.
export function siteKey(name, root) {
  return `${name}-${createHash("sha256").update(resolve(root)).digest("hex").slice(0, 8)}`;
}

// Where the notes go: the `inbox` option (a path, or a function of the site's name and folder),
// else PAGE_EDITS_INBOX, else `.page-edits/notes.jsonl` in the site. A relative path is the site's.
export function resolveInbox({ inbox, site, root, env = process.env }) {
  const chosen = typeof inbox === "function" ? inbox(site, root) : inbox ?? env.PAGE_EDITS_INBOX;
  return chosen ? resolve(root, chosen) : defaultInbox(root);
}

// `site` names the site; it defaults to PAGE_EDITS_SITE, then the site folder's name.
export default function pageEdits({ site, inbox } = {}) {
  let handler;
  let storeFile;
  return {
    name: "page-edits",
    apply: "serve",
    config(config) {
      // The inbox changes with every note and nothing on the page imports it, so the file watcher
      // leaves it alone: the file itself, or its whole folder when that folder is the inbox's own.
      const root = resolve(config.root ?? process.cwd());
      const file = resolveInbox({ inbox, site: site ?? process.env.PAGE_EDITS_SITE ?? basename(root), root });
      const inside = relative(root, file);
      if (inside.startsWith("..") || isAbsolute(inside)) return undefined;
      const own = basename(dirname(file)) === INBOX_FOLDER;
      const record = changePaths(file);
      const ignored = own ? [`${dirname(file)}/**`] : [file, record.changes, `${record.before}/**`, `${record.rounds}/**`, `${record.kept}/**`];
      return { server: { watch: { ignored } } };
    },
    configResolved(config) {
      const name = site ?? process.env.PAGE_EDITS_SITE ?? basename(config.root);
      if (!SITE_NAME.test(name)) throw new Error(`page-edits: bad site name "${name}"`);
      storeFile = resolveInbox({ inbox, site: name, root: config.root });
      handler = createHandler({ root: config.root, storeFile, site: siteKey(name, config.root) });
      config.logger.info(`  page-edits: notes go to ${storeFile}`);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => handler(req, res, next));
    },
    transformIndexHtml() {
      return [{ tag: "script", attrs: { type: "module", src: `${BASE}/client.js` }, injectTo: "body" }];
    },
  };
}
