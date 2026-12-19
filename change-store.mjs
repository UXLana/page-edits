// Where the change view keeps its record, beside the notes inbox, and the few writes it makes.
//
// With the default inbox, `.page-edits/notes.jsonl`, the record is `.page-edits/changes.jsonl`, the
// pictures of spots before they were edited are in `.page-edits/before/`, and the source as it was
// when a round started is in `.page-edits/rounds/` (a list of files per round) and
// `.page-edits/kept/` (each file's text, named by its hash, so a file kept by two rounds is stored
// once). An inbox in any other folder, `notes/my-site.jsonl`, gets `notes/my-site.changes.jsonl` and
// `notes/my-site.before/` and so on, so two sites sharing a folder never mix and nothing lands
// under a plain name beside the site's own files.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checkAnchor, checkChange, checkEdits, CHANGE_FORMAT, foldChanges, parseLines } from "./changes.mjs";
import { appendLine, INBOX_FOLDER } from "./store.mjs";

export const MAX_PICTURE_BYTES = 3 * 1024 * 1024;

export function changePaths(inbox) {
  const folder = dirname(inbox);
  const own = basename(folder) === INBOX_FOLDER;
  const stem = own ? "" : `${basename(inbox, ".jsonl")}.`;
  return {
    folder,
    changes: join(folder, `${stem}changes.jsonl`),
    before: join(folder, `${stem}before`),
    rounds: join(folder, `${stem}rounds`),
    kept: join(folder, `${stem}kept`),
  };
}

// Writes a file in one of the record's folders, after the inbox folder's own `.gitignore`.
export function writeKept(paths, file, content) {
  if (basename(paths.folder) === INBOX_FOLDER && !existsSync(join(paths.folder, ".gitignore"))) {
    mkdirSync(paths.folder, { recursive: true });
    writeFileSync(join(paths.folder, ".gitignore"), "# page-edits notes stay on this machine.\n*\n");
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export function readChangeEvents(paths) {
  return existsSync(paths.changes) ? parseLines(readFileSync(paths.changes, "utf8")) : [];
}

export function readChanges(paths) {
  return foldChanges(readChangeEvents(paths));
}

const stamp = (now) => now.toISOString();

export function appendRound(paths, root, now = new Date()) {
  const round = randomUUID();
  appendLine(paths.changes, { type: "round", format: CHANGE_FORMAT, round, at: stamp(now), root });
  return round;
}

// Records one change in the latest round. `notes` lets a change name the note it applied: her words
// then come from that note unless given.
export function appendChange(paths, fields, { notes = [], now = new Date() } = {}) {
  const { round } = readChanges(paths);
  if (!round) throw new Error("page-edits: no round started; run `page-edits round start` before the first edit");
  if (round.finished) throw new Error("page-edits: this round is finished; start a new round for more changes");
  let given = fields;
  if (fields && Number.isInteger(fields.note)) {
    const note = notes.find((n) => n.id === fields.note);
    if (!note) throw new Error(`page-edits: no note ${fields.note}`);
    given = { asked: note.comment, page: note.page?.split(/[?#]/)[0] || "/", ...fields };
  }
  const checked = checkChange(given);
  if (checked.error) throw new Error(`page-edits: ${checked.error}`);
  const uid = randomUUID();
  appendLine(paths.changes, { type: "change", format: CHANGE_FORMAT, round: round.id, uid, at: stamp(now), ...checked.change });
  return readChanges(paths).changes.find((c) => c.uid === uid);
}

// More source edits for a change already recorded, found by its number in the list.
export function appendEdits(paths, n, edits, now = new Date()) {
  const { round, changes } = readChanges(paths);
  if (!round) throw new Error("page-edits: no round started");
  if (round.finished) throw new Error("page-edits: this round is finished");
  const change = changes.find((c) => c.n === n);
  if (!change) throw new Error(`page-edits: no change ${n} in this round`);
  const checked = checkEdits(edits);
  if (checked.error) throw new Error(`page-edits: ${checked.error}`);
  appendLine(paths.changes, { type: "edits", format: CHANGE_FORMAT, round: round.id, change: change.uid, edits: checked.edits, at: stamp(now) });
}

export function appendFinished(paths, now = new Date()) {
  const { round } = readChanges(paths);
  if (!round) throw new Error("page-edits: no round started");
  appendLine(paths.changes, { type: "finished", format: CHANGE_FORMAT, round: round.id, at: stamp(now) });
}

// Asks the open page for a picture of a spot; the page answers through the dev server, which
// writes `<id>.svg` in the before folder.
export function appendPictureRequest(paths, { page, anchor }, now = new Date()) {
  const checked = checkAnchor(anchor);
  if (checked.error) throw new Error(`page-edits: ${checked.error}`);
  if (typeof page !== "string" || !page.startsWith("/")) throw new Error("page-edits: --page: the page's address, starting with /");
  const { round } = readChanges(paths);
  const id = `before-${randomUUID().slice(0, 8)}`;
  appendLine(paths.changes, { type: "picture", format: CHANGE_FORMAT, id, round: round?.id ?? null, page, anchor: checked.anchor, at: stamp(now) });
  return id;
}

export function appendPictureMissing(paths, id, now = new Date()) {
  appendLine(paths.changes, { type: "picture-missing", format: CHANGE_FORMAT, id, at: stamp(now) });
}

export const pictureFile = (paths, id) => join(paths.before, `${id}.svg`);

// Pictures the page has been asked for and has not yet taken.
export function pendingPictures(paths) {
  return readChanges(paths).pictures.filter((p) => !p.missing && !existsSync(pictureFile(paths, p.id)));
}

// What the page needs: the latest round's changes in plain words and where they are on the page.
// Source edits stay out; the page never shows a file.
export function pageView(paths) {
  const { round, changes } = readChanges(paths);
  return {
    round: round ? { id: round.id, at: round.at, finished: round.finished } : null,
    changes: changes.map(({ n, kind, page, anchor, before, now, on, asked, askedFor, picture }) => ({
      n, kind, page, anchor, before, now, on, asked, askedFor,
      picture: picture && existsSync(pictureFile({ before: paths.before }, picture.replace(/\.svg$/, ""))) ? picture : null,
    })),
    pictures: pendingPictures(paths).map(({ id, page, anchor }) => ({ id, page, anchor })),
  };
}
