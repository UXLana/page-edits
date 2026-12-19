// The receiving session's commands for the change view. Run from the site's folder (or give
// `--root <site folder>` to `round start`); every command takes `--inbox <file>` like the rest.
//
//   page-edits round start          before the first edit: starts a round and keeps the source as it is
//   page-edits change add           records one change; JSON on stdin (see checkChange in changes.mjs)
//   page-edits change edits <n>     more source edits for change n; a JSON list on stdin
//   page-edits picture --page <path> --text <words> [--near <words>] [--selector <css>] [--index <n>]
//                                   before a layout edit: the open page takes a picture of that spot
//   page-edits round check          what in the source no recorded change explains (JSON)
//   page-edits round finish         refuses while anything is unexplained; then the list ends
//                                   "Nothing else changed", or names the changes nobody asked for
//   page-edits changes [--json]     the list, in the words the page shows: say it in chat

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  appendChange, appendEdits, appendFinished, appendPictureRequest, appendRound, changePaths, pictureFile, readChanges,
} from "./change-store.mjs";
import { listLines } from "./changes.mjs";
import { checkRound, keepSource } from "./snapshot.mjs";
import { readNotes } from "./store.mjs";

export const CHANGE_COMMANDS = new Set(["round", "change", "changes", "picture"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(input, what) {
  if (!input) throw new Error(`page-edits: give ${what} as JSON on stdin`);
  try {
    return JSON.parse(input);
  } catch {
    throw new Error(`page-edits: ${what} on stdin is not JSON: ${input.slice(0, 80)}`);
  }
}

// A recorded edit whose text is not in its file explains nothing, so it cannot hide a change; it is
// said so the record can be put right, but it does not stop the round.
function slips(result) {
  return result.editsNotFound.map(
    (slip) => `change ${slip.change}: its edit in ${slip.file} is not in the file as recorded: ${JSON.stringify(slip.text.slice(0, 80))}`,
  );
}

function summary(result) {
  const lines = [];
  for (const file of result.unexplained) {
    const where = file.new ? " (new file)" : file.deleted ? " (file removed)" : "";
    for (const run of file.removed) lines.push(`${file.file}${where}: lines ${run.from}-${run.to} of the kept source removed, and no change explains it`);
    for (const run of file.added) lines.push(`${file.file}${where}: lines ${run.from}-${run.to} added, and no change explains it`);
  }
  return lines;
}

export async function changeMain(words, options, { out, err, readStdin }) {
  const fail = (message, code = 1) => (err(message), code);
  const paths = changePaths(options.inbox);
  const [command, sub, arg] = words;
  try {
    if (command === "round" && sub === "start") {
      const root = resolve(options.root ?? process.cwd());
      if (!existsSync(root)) return fail(`page-edits: no folder ${root}`);
      const round = appendRound(paths, root);
      const kept = keepSource(paths, root, round);
      out(`Round started. Kept ${kept} source files as they are now. Record each change with \`page-edits change add\` as you make it.`);
      return 0;
    }
    if (command === "round" && (sub === "check" || sub === "finish")) {
      const state = readChanges(paths);
      if (!state.round) return fail("page-edits: no round started");
      const result = checkRound(paths, state.round, state.changes);
      const problems = summary(result);
      if (sub === "check") {
        out(JSON.stringify(result, null, 2));
        if (problems.length || result.editsNotFound.length) err([...slips(result), ...problems].join("\n"));
        return 0;
      }
      if (state.round.finished) return fail("page-edits: this round is already finished");
      if (problems.length) {
        return fail(
          [
            "page-edits: not finished. Explain each of these first: add the edit to the change it belongs to",
            "(`page-edits change edits <n>`), or record it as a change nobody asked for (askedFor: false), or undo it.",
            ...problems,
            ...slips(result),
          ].join("\n"),
        );
      }
      if (result.editsNotFound.length) err(slips(result).join("\n"));
      appendFinished(paths);
      for (const line of listLines(readChanges(paths))) out(line);
      return 0;
    }
    if (command === "change" && sub === "add") {
      const fields = readJson(await readStdin(), "the change");
      const change = appendChange(paths, fields, { notes: readNotes(options.inbox) });
      out(`change ${change.n} recorded: ${change.kind}${change.askedFor ? "" : ", not asked for"}`);
      return 0;
    }
    if (command === "change" && sub === "edits" && arg) {
      const given = readJson(await readStdin(), "the edits");
      appendEdits(paths, Number(arg), Array.isArray(given) ? given : given.edits);
      out(`change ${arg}: edits added`);
      return 0;
    }
    if (command === "changes") {
      const state = readChanges(paths);
      if (options.json) {
        out(JSON.stringify({ round: state.round && { ...state.round, root: undefined }, changes: state.changes }, null, 2));
      } else for (const line of listLines(state)) out(line);
      return 0;
    }
    if (command === "picture") {
      const anchor = {};
      for (const key of ["text", "selector", "near"]) if (options[key]) anchor[key] = options[key];
      if (options.index !== undefined) anchor.index = Number(options.index);
      const id = appendPictureRequest(paths, { page: options.page ?? "/", anchor });
      const waitMs = Math.min(Number(options.wait ?? 20), 120) * 1000;
      const until = Date.now() + waitMs;
      while (Date.now() < until) {
        if (existsSync(pictureFile(paths, id))) {
          out(JSON.stringify({ picture: `${id}.svg` }));
          return 0;
        }
        if (readChanges(paths).pictures.find((p) => p.id === id)?.missing) {
          return fail(`page-edits: the page could not find that spot on ${options.page ?? "/"}. Check the words (or selector) and try again.`);
        }
        await sleep(250);
      }
      return fail(
        `page-edits: no open page took the picture. Open ${options.page ?? "/"} on the dev server (the browser pane is fine), then try again.`,
      );
    }
  } catch (problem) {
    return fail(problem.message);
  }
  return fail("usage: page-edits round start|check|finish · change add · change edits <n> · changes [--json] · picture --page <path> --text <words>", 2);
}
