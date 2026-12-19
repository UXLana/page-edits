// The change view: its record, the words she reads, how a spot is found, the check for changes
// nobody asked for, and the dev server's routes. The overlay itself is tested in a browser (e2e.mjs).

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { changePaths, pageView, readChanges } from "../change-store.mjs";
import { checkChange, closingLine, codeWordsIn, describeChange, foldChanges, listLines, rankAnchor } from "../changes.mjs";
import { diffLines } from "../snapshot.mjs";
import { appendNote } from "../store.mjs";
import { createHandler } from "../vite-plugin.mjs";

const exec = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "../cli.mjs");

function site() {
  const root = mkdtempSync(join(tmpdir(), "page-edits-change-view-"));
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const read = (path) => readFileSync(join(root, path), "utf8");
  const edit = (path, from, to) => {
    const text = read(path);
    assert.ok(text.includes(from), `${path} holds ${from}`);
    write(path, text.replace(from, to));
  };
  // Runs the command from the site's folder; resolves to { code, out, err } whatever the exit.
  const run = (args, input) =>
    new Promise((resolve) => {
      const child = execFile(process.execPath, [CLI, ...args], { cwd: root }, (error, out, err) =>
        resolve({ code: error ? error.code : 0, out, err }),
      );
      child.stdin.end(input === undefined ? "" : typeof input === "string" ? input : JSON.stringify(input));
    });
  return { root, write, read, edit, run, done: () => rmSync(root, { recursive: true, force: true }) };
}

const words = (extra = {}) => ({
  kind: "words",
  before: "Book a visit",
  now: "Book your visit",
  asked: "make the button warmer",
  anchor: { text: "Book your visit" },
  ...extra,
});

// --- the record ----------------------------------------------------------------------------------

test("a change is checked: its kind, plain words for layout and behaviour, her words when asked", () => {
  assert.ok(checkChange(words()).change);
  assert.match(checkChange(words({ kind: "colour" })).error, /kind/);
  assert.match(checkChange(words({ anchor: {} })).error, /anchor/);
  assert.match(checkChange(words({ asked: "" })).error, /her words/);
  assert.match(checkChange(words({ askedFor: false })).error, /leave it out/);
  assert.ok(checkChange(words({ askedFor: false, asked: undefined })).change);
  assert.match(checkChange({ ...words(), kind: "behaviour" }).error, /what she clicks/);
  assert.ok(checkChange({ ...words(), kind: "behaviour", on: "Book now", before: "It opened a new page.", now: "It opens a form here." }).change);
  assert.match(checkChange(words({ edits: [{ file: "../outside.tsx", before: "a", after: "b" }] })).error, /inside the site/);
  assert.match(checkChange(words({ edits: [{ file: "/abs/App.tsx", before: "a", after: "b" }] })).error, /inside the site/);
  assert.match(checkChange(words({ picture: "../x.svg" })).error, /picture/);
});

test("layout and behaviour descriptions refuse file names, ids and code words; page words may quote anything", () => {
  const layout = (before, now) => checkChange({ kind: "layout", before, now, asked: "tidy it", anchor: { selector: "main" } });
  assert.match(layout("The cards sat in App.tsx", "Now in a row.").error, /file name/);
  assert.match(layout("The cards were stacked.", "Set gridTemplateColumns to three.").error, /code name/);
  assert.match(layout("The cards were stacked.", "Follows D-SL-074.").error, /an id/);
  assert.match(layout("The button was #1f5f4a.", "Now darker.").error, /colour code/);
  assert.match(layout("A <div> wrapped it.", "Now a list.").error, /tag/);
  assert.ok(layout("The three plans were stacked.", "The three plans sit side by side, 24px apart.").change);
  assert.ok(checkChange(words({ before: "Export to .csv", now: "Download as CSV (App.tsx)" })).change);
  assert.deepEqual(codeWordsIn("The plans sit side by side."), []);
});

test("the latest round is what the page shows; asked changes are numbered first, then the unasked", () => {
  const events = [
    { type: "round", round: "old", at: "t0" },
    { type: "change", round: "old", uid: "x", ...checkChange(words()).change },
    { type: "round", round: "r", at: "t1" },
    { type: "change", round: "r", uid: "a", ...checkChange(words()).change },
    { type: "change", round: "r", uid: "u", ...checkChange({ kind: "layout", askedFor: false, before: "Small type.", now: "Larger type.", anchor: { text: "Questions?" } }).change },
    { type: "change", round: "r", uid: "b", ...checkChange({ kind: "layout", before: "Stacked.", now: "In a row.", asked: "side by side", anchor: { selector: ".plans" } }).change },
    { type: "edits", round: "r", change: "b", edits: [{ file: "src/a.css", before: "x", after: "y" }] },
    { type: "change", round: "r", uid: "future", format: 99, kind: "words" },
  ];
  const state = foldChanges(events);
  assert.equal(state.round.id, "r");
  assert.deepEqual(state.changes.map((c) => [c.n, c.uid]), [[1, "a"], [2, "b"], [3, "u"]]);
  assert.equal(state.changes[1].edits.length, 1);
  assert.equal(state.round.finished, false);
  assert.equal(closingLine(state), "Still checking whether anything else changed.");
  const finished = foldChanges([...events, { type: "finished", round: "r", at: "t2" }]);
  assert.match(closingLine(finished), /^One change was not asked for/);
  const clean = foldChanges([...events.slice(0, 4), { type: "finished", round: "r", at: "t2" }]);
  assert.equal(closingLine(clean), "Nothing else changed.");
});

test("the list she reads says before, now and her words, with no file, id or note number", () => {
  const state = foldChanges([
    { type: "round", round: "r", at: "t" },
    { type: "change", round: "r", uid: "a", ...checkChange(words({ note: 7, edits: [{ file: "src/App.tsx", before: "Book a visit", after: "Book your visit" }] })).change },
    { type: "change", round: "r", uid: "b", ...checkChange({ kind: "behaviour", on: "Book your visit", before: "It took you to a booking page.", now: "It opens a short form here.", asked: "keep booking on this page", anchor: { text: "Book your visit" } }).change },
    { type: "finished", round: "r", at: "t" },
  ]);
  const text = listLines(state).join("\n");
  assert.match(text, /1\. Words\n   Before: “Book a visit”\n   Now: “Book your visit”\n   You asked: “make the button warmer”/);
  assert.match(text, /2\. On click\n   When you click: “Book your visit”\n   Before: It took you to a booking page\.\n   Now: It opens a short form here\./);
  assert.match(text, /Nothing else changed\.$/);
  assert.doesNotMatch(text, /App\.tsx|src\/|note 7|#7/);
  assert.equal(describeChange(state.changes[1]).summary, "Clicking “Book your visit”: it opens a short form here.");
});

// --- finding the spot ----------------------------------------------------------------------------

test("an anchor finds its spot: exact words first, the words around it decide, an index picks one", () => {
  const spots = [
    { text: "Book your visit today", context: "Plans", depth: 3 },
    { text: "Book your visit", context: "Plans", depth: 4 },
    { text: "Book your visit", context: "Footer links", depth: 4 },
  ];
  assert.deepEqual(rankAnchor(spots, { text: "Book your visit" }), { index: 1, status: "ambiguous" });
  assert.deepEqual(rankAnchor(spots, { text: "Book your visit", near: "footer" }), { index: 2, status: "found" });
  assert.deepEqual(rankAnchor(spots, { text: "book  YOUR\u00a0visit", index: 2 }), { index: 2, status: "found" });
  assert.deepEqual(rankAnchor(spots, { text: "Book your visit today" }), { index: 0, status: "found" });
  assert.deepEqual(rankAnchor(spots, { text: "Cancel" }), { index: -1, status: "missing" });
  assert.deepEqual(rankAnchor([{ text: "We’ll confirm “soon” — promise", context: "", depth: 1 }], { text: `We'll confirm "soon" - promise` }), { index: 0, status: "found" });
  assert.deepEqual(rankAnchor([{ text: "<main>", context: "", depth: 0 }], { selector: "main" }), { index: 0, status: "found" });
});

// --- nothing else changed ------------------------------------------------------------------------

test("lines are compared with spacing evened out; blank lines and indentation are not changes", () => {
  assert.deepEqual(diffLines("a\nb\nc", "a\nB\nc"), { removed: [1], added: [1] });
  assert.deepEqual(diffLines("a\nb\nc", "a\n  b\n\nc"), { removed: [], added: [] });
  assert.deepEqual(diffLines("a\nc", "a\nb\nc"), { removed: [], added: [1] });
  assert.deepEqual(diffLines("a\nb\nc\nd", "a\nd"), { removed: [1, 2], added: [] });
});

test("a round refuses to finish until every changed line belongs to a recorded change", async () => {
  const s = site();
  try {
    s.write("index.html", "<main>\n  <h1>Book a visit</h1>\n</main>\n");
    s.write("src/style.css", ".plans { display: grid; grid-template-columns: 1fr; }\n.help { font-size: 14px; }\n");
    s.write("src/old.js", "export const legacy = true;\n");
    s.write("src/App.test.js", "test('x', () => {});\n");
    assert.equal((await s.run(["change", "add"], words())).code, 1, "no round yet");
    assert.match((await s.run(["round", "start"])).out, /Kept 3 source files/);

    s.edit("index.html", "Book a visit", "Book your visit");
    s.edit("src/style.css", "grid-template-columns: 1fr;", "grid-template-columns: repeat(3, 1fr);");
    s.edit("src/style.css", "font-size: 14px;", "font-size: 15px;");
    s.write("src/new.js", "export const added = 1;\n");
    rmSync(join(s.root, "src/old.js"));
    s.write("src/App.test.js", "test('y', () => {});\n"); // tests do not draw the page

    assert.equal((await s.run(["change", "add"], words({ edits: [{ file: "index.html", before: "Book a visit", after: "Book your visit" }] }))).code, 0);
    const layout = { kind: "layout", before: "The plans were stacked.", now: "The plans sit side by side.", asked: "put them side by side", anchor: { selector: ".plans" } };
    assert.equal((await s.run(["change", "add"], layout)).code, 0);

    const refused = await s.run(["round", "finish"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, /src\/style\.css: lines 1-2 added, and no change explains it/);
    assert.match(refused.err, /src\/style\.css: lines 1-2 of the kept source removed/);
    assert.match(refused.err, /src\/new\.js \(new file\)/);
    assert.match(refused.err, /src\/old\.js \(file removed\)/);
    assert.doesNotMatch(refused.err, /index\.html|App\.test/);

    const check = JSON.parse((await s.run(["round", "check"])).out);
    assert.deepEqual(check.changedFiles, ["index.html", "src/new.js", "src/old.js", "src/style.css"]);

    // The layout change's edit was not recorded with it: added afterwards, by its number.
    assert.equal((await s.run(["change", "edits", "2"], [{ file: "src/style.css", before: "grid-template-columns: 1fr;", after: "grid-template-columns: repeat(3, 1fr);" }])).code, 0);
    const unasked = (change) => s.run(["change", "add"], { kind: "layout", askedFor: false, anchor: { text: "Book your visit" }, ...change });
    assert.equal((await unasked({ before: "The questions line was small.", now: "It is a little larger.", edits: [{ file: "src/style.css", before: "font-size: 14px;", after: "font-size: 15px;" }] })).code, 0);
    assert.equal((await unasked({ before: "Nothing was set up for the new part.", now: "A new part is ready for later.", edits: [{ file: "src/new.js", before: "", after: "export const added = 1;" }] })).code, 0);
    const slip = await unasked({ before: "An old switch was on.", now: "It is gone.", edits: [{ file: "src/old.js", before: "export const legacy = false;", after: "" }] });
    assert.equal(slip.code, 0);
    const notFound = await s.run(["round", "finish"]);
    assert.equal(notFound.code, 1, "the slipped edit explains nothing, so the removed file is still unexplained");
    assert.match(notFound.err, /src\/old\.js \(file removed\)/);
    assert.match(notFound.err, /change 5: its edit in src\/old\.js is not in the file as recorded/);
    assert.equal((await s.run(["change", "edits", "5"], [{ file: "src/old.js", before: "export const legacy = true;", after: "" }])).code, 0);
    const finished = await s.run(["round", "finish"]);
    assert.equal(finished.code, 0, finished.err);
    assert.match(finished.err, /change 5: its edit in src\/old\.js is not in the file as recorded/, "said, not blocking");
    assert.match(finished.out, /3 changes were not asked for/);
  } finally {
    s.done();
  }
});

test("a finished round lists its changes, ends with what nobody asked for, and takes no more", async () => {
  const s = site();
  try {
    s.write("src/App.jsx", "export const App = () => <button>Book a visit</button>;\n");
    s.write("src/app.css", ".help { font-size: 14px; }\n");
    await s.run(["round", "start"]);
    s.edit("src/App.jsx", "Book a visit", "Book your visit");
    s.edit("src/app.css", "14px", "15px");
    await s.run(["change", "add"], words({ edits: [{ file: "src/App.jsx", before: "Book a visit", after: "Book your visit" }] }));
    await s.run(["change", "add"], { kind: "layout", askedFor: false, before: "Small type.", now: "Larger type.", anchor: { text: "Questions" }, edits: [{ file: "src/app.css", before: "14px", after: "15px" }] });
    const finished = await s.run(["round", "finish"]);
    assert.equal(finished.code, 0, finished.err);
    assert.match(finished.out, /^1\. Words/m);
    assert.match(finished.out, /^2\. Layout · not asked for/m);
    assert.match(finished.out, /One change was not asked for\. It is marked with ! on the page\./);
    assert.equal((await s.run(["changes"])).out, finished.out);
    assert.equal((await s.run(["change", "add"], words())).code, 1);
    assert.equal((await s.run(["round", "finish"])).code, 1);
  } finally {
    s.done();
  }
});

test("a change that applied a note takes her words from it", async () => {
  const s = site();
  try {
    s.write("src/App.jsx", "export const App = () => <h1>Book a visit</h1>;\n");
    appendNote(join(s.root, ".page-edits/notes.jsonl"), { root: s.root, page: "/plans?x=1", selected: "Book a visit", comment: "warmer, and say who it is for" });
    await s.run(["round", "start"]);
    const added = await s.run(["change", "add"], { kind: "words", note: 1, before: "Book a visit", now: "Book your visit", anchor: { text: "Book your visit" } });
    assert.equal(added.code, 0, added.err);
    const [change] = readChanges(changePaths(join(s.root, ".page-edits/notes.jsonl"))).changes;
    assert.equal(change.asked, "warmer, and say who it is for");
    assert.equal(change.page, "/plans");
    assert.equal((await s.run(["change", "add"], { ...words(), note: 9 })).code, 1);
  } finally {
    s.done();
  }
});

// --- the dev server ------------------------------------------------------------------------------

async function serve(root, inbox) {
  const handler = createHandler({ root, storeFile: inbox, site: "test-site" });
  const server = createServer((req, res) => handler(req, res, () => ((res.statusCode = 404), res.end())));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test("the page gets the round in plain words and never a file; pictures only when the session asked", async () => {
  const s = site();
  const inbox = join(s.root, ".page-edits/notes.jsonl");
  const paths = changePaths(inbox);
  const { base, close } = await serve(s.root, inbox);
  try {
    s.write("src/App.jsx", "export const App = () => <h1>Book a visit</h1>;\n");
    await s.run(["round", "start"]);
    await s.run(["change", "add"], words({ edits: [{ file: "src/App.jsx", before: "Book a visit", after: "Book your visit" }] }));
    const view = await (await fetch(`${base}/__page-edits/changes`)).json();
    assert.equal(view.changes[0].n, 1);
    assert.equal(view.changes[0].asked, "make the button warmer");
    assert.doesNotMatch(JSON.stringify(view), /App\.jsx|edits|root/);
    for (const module of ["change-view.js", "changes.mjs"]) {
      const response = await fetch(`${base}/__page-edits/${module}`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /javascript/);
    }
    assert.equal((await fetch(`${base}/__page-edits/constructor`)).status, 404);

    const post = (path, body, headers = { "X-Page-Edits": "1" }) => fetch(`${base}/__page-edits/pictures/${path}`, { method: "POST", headers, body });
    assert.equal((await post("before-1234abcd", "<svg></svg>")).status, 409, "nobody asked for it");

    const asking = s.run(["picture", "--page", "/", "--selector", "main", "--wait", "10"]);
    let pending = [];
    for (let i = 0; i < 40 && pending.length === 0; i += 1) {
      pending = (await (await fetch(`${base}/__page-edits/changes`)).json()).pictures;
      if (!pending.length) await new Promise((r) => setTimeout(r, 100));
    }
    const [{ id }] = pending;
    assert.equal((await post(id, "<svg></svg>", {})).status, 403, "the header another site's page cannot send");
    assert.equal((await post(id, "<html>not a picture</html>")).status, 400);
    assert.equal((await post(id, `<svg>${"x".repeat(3 * 1024 * 1024)}</svg>`)).status, 413);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>`;
    assert.equal((await post(id, svg)).status, 201);
    assert.equal((await post(id, svg)).status, 409, "taken once");
    const answered = await asking;
    assert.equal(answered.code, 0, answered.err);
    assert.deepEqual(JSON.parse(answered.out), { picture: `${id}.svg` });
    assert.equal(readFileSync(join(paths.before, `${id}.svg`), "utf8"), svg);

    const shown = await fetch(`${base}/__page-edits/before/${id}.svg`);
    assert.equal(shown.status, 200);
    assert.match(shown.headers.get("content-type"), /image\/svg\+xml/);
    assert.match(shown.headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(shown.headers.get("x-content-type-options"), "nosniff");
    assert.equal((await fetch(`${base}/__page-edits/before/..%2Fchanges.jsonl`)).status, 404);
    assert.equal((await fetch(`${base}/.page-edits/changes.jsonl`)).status, 404);

    const missing = s.run(["picture", "--page", "/", "--text", "Not on the page", "--wait", "10"]);
    let other = [];
    for (let i = 0; i < 40 && other.length === 0; i += 1) {
      other = (await (await fetch(`${base}/__page-edits/changes`)).json()).pictures;
      if (!other.length) await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal((await post(`${other[0].id}/missing`, "")).status, 200);
    const told = await missing;
    assert.equal(told.code, 1);
    assert.match(told.err, /could not find that spot/);
    assert.equal(pageView(paths).pictures.length, 0);
  } finally {
    await close();
    s.done();
  }
});

test("with an inbox elsewhere, the record sits beside it under the inbox's name, and is never served", async () => {
  const s = site();
  const inbox = join(s.root, "notes/my-site.jsonl");
  const paths = changePaths(inbox);
  assert.equal(paths.changes, join(s.root, "notes/my-site.changes.jsonl"));
  assert.equal(paths.before, join(s.root, "notes/my-site.before"));
  const { base, close } = await serve(s.root, inbox);
  try {
    s.write("src/App.jsx", "export const App = () => <h1>Hello</h1>;\n");
    assert.equal((await s.run(["round", "start", "--inbox", inbox])).code, 0);
    assert.ok(existsSync(paths.changes));
    assert.equal((await fetch(`${base}/notes/my-site.changes.jsonl`)).status, 404);
    assert.equal((await fetch(`${base}/notes/my-site.rounds/`)).status, 404);
  } finally {
    await close();
    s.done();
  }
});

test("a round keeps src/ and the files beside it, never other folders, tests or lock files", async () => {
  const { roundFiles } = await import("../snapshot.mjs");
  const s = site();
  try {
    for (const path of ["src/App.tsx", "src/ui/card.css", "src/App.test.tsx", "index.html", "vite.config.ts", "package.json", "package-lock.json", "docs/notes.md", "public/x.js", ".hidden.js"]) {
      s.write(path, "x\n");
    }
    assert.deepEqual(roundFiles(s.root), ["index.html", "package.json", "src/App.tsx", "src/ui/card.css", "vite.config.ts"]);
    assert.deepEqual(rankAnchor([{ text: "Long text in the first" }, { text: "Short" }], { selector: ".plan" }), { index: 0, status: "ambiguous" });
  } finally {
    s.done();
  }
});
