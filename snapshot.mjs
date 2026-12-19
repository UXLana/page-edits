// Finding changes nobody asked for. When a round starts, the site's source is kept as it was. When
// the session has applied the comments, every line that differs from the kept source must belong to
// a recorded change: a line no recorded edit explains is a change nobody asked for. The session
// records each one in plain words (askedFor: false), and only then can it finish the round, so the
// page says "Nothing else changed" only when the source agrees.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { writeKept } from "./change-store.mjs";

// What draws the page: the finder's source files, and the style files it leaves out.
const EXTENSIONS = new Set([
  ".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mdx", ".md", ".html", ".json",
  ".css", ".scss", ".sass", ".less", ".vue", ".svelte", ".astro",
]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", ".next", ".vite", "coverage", "public", "__tests__"]);
const TEST_FILE = /(?:\.test\.|\.spec\.|\.fixture)/;
const LOCK_FILE = /(?:-lock\.json|\.lock)$/;
const MAX_FILE_BYTES = 1_000_000;
const KEEP_ROUNDS = 5;

export function roundFiles(root) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(path);
      } else if (EXTENSIONS.has(extname(entry.name)) && !TEST_FILE.test(entry.name) && !LOCK_FILE.test(entry.name) && statSync(path).size <= MAX_FILE_BYTES) {
        files.push(path);
      }
    }
  };
  // With a src/ folder: src/, and the files beside it (index.html, the Vite and style configs),
  // never the other folders (docs, tests, drafts).
  const top = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isFile() && !entry.name.startsWith(".") && EXTENSIONS.has(extname(entry.name)) && !TEST_FILE.test(entry.name) &&
        !LOCK_FILE.test(entry.name) && statSync(path).size <= MAX_FILE_BYTES) {
        files.push(path);
      }
    }
  };
  const src = join(root, "src");
  if (existsSync(src)) {
    walk(src);
    top(root);
  } else {
    walk(root);
  }
  return files.map((file) => relative(root, file).split(sep).join("/")).sort();
}

const hash = (text) => createHash("sha256").update(text).digest("hex");
const manifestFile = (paths, round) => join(paths.rounds, `${round}.json`);

// Keeps the source as it is now, for a round about to start. Old rounds beyond the last few are let
// go, with the kept text no remaining round needs.
export function keepSource(paths, root, round) {
  const files = {};
  for (const rel of roundFiles(root)) {
    const text = readFileSync(join(root, rel), "utf8");
    const sum = hash(text);
    files[rel] = sum;
    const kept = join(paths.kept, sum);
    if (!existsSync(kept)) writeKept(paths, kept, text);
  }
  writeKept(paths, manifestFile(paths, round), JSON.stringify({ round, root, at: new Date().toISOString(), files }));
  prune(paths);
  return Object.keys(files).length;
}

function prune(paths) {
  if (!existsSync(paths.rounds)) return;
  const manifests = readdirSync(paths.rounds)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ name, time: statSync(join(paths.rounds, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  for (const old of manifests.slice(KEEP_ROUNDS)) rmSync(join(paths.rounds, old.name), { force: true });
  const needed = new Set();
  for (const { name } of manifests.slice(0, KEEP_ROUNDS)) {
    try {
      for (const sum of Object.values(JSON.parse(readFileSync(join(paths.rounds, name), "utf8")).files)) needed.add(sum);
    } catch {
      return; // an unreadable list: keep everything rather than guess
    }
  }
  if (!existsSync(paths.kept)) return;
  for (const sum of readdirSync(paths.kept)) if (!needed.has(sum)) rmSync(join(paths.kept, sum), { force: true });
}

// Lines are compared with their spacing evened out, and blank lines are not changes: moving code
// in or out, or a formatter's pass, does not change the page.
const key = (line) => line.replace(/\s+/g, " ").trim();

// The lines removed from `before` and added in `after`, by 0-based line number, from a longest
// common subsequence of the lines between their common start and end.
export function diffLines(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const ka = a.map(key);
  const kb = b.map(key);
  let start = 0;
  while (start < a.length && start < b.length && ka[start] === kb[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && ka[endA - 1] === kb[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const removed = [];
  const added = [];
  const n = endA - start;
  const m = endB - start;
  if (n * m > 25_000_000) {
    for (let i = start; i < endA; i += 1) removed.push(i);
    for (let j = start; j < endB; j += 1) added.push(j);
  } else if (n > 0 || m > 0) {
    // lengths[i][j]: the longest common run of a[start+i..] and b[start+j..].
    const width = m + 1;
    const lengths = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        lengths[i * width + j] =
          ka[start + i] === kb[start + j]
            ? lengths[(i + 1) * width + j + 1] + 1
            : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && ka[start + i] === kb[start + j]) {
        i += 1;
        j += 1;
      } else if (j < m && (i === n || lengths[i * width + j + 1] >= lengths[(i + 1) * width + j])) {
        added.push(start + j);
        j += 1;
      } else {
        removed.push(start + i);
        i += 1;
      }
    }
  }
  return {
    removed: removed.filter((i) => ka[i] !== ""),
    added: added.filter((j) => kb[j] !== ""),
  };
}

// The 0-based lines that each place `text` appears in `content` spans.
function linesOf(content, text) {
  const spans = [];
  if (!text) return spans;
  let from = 0;
  for (;;) {
    const at = content.indexOf(text, from);
    if (at === -1) return spans;
    const first = content.slice(0, at).split("\n").length - 1;
    const last = first + text.split("\n").length - 1;
    spans.push([first, last]);
    from = at + Math.max(1, text.length);
  }
}

const within = (spans, line) => spans.some(([first, last]) => line >= first && line <= last);

// Groups line numbers into runs of neighbours, each with its text.
function runs(lines, text) {
  const out = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last && line === last.to + 1) {
      last.to = line;
      last.text.push(text[line]);
    } else out.push({ from: line, to: line, text: [text[line]] });
  }
  return out.map(({ from, to, text: body }) => ({ from: from + 1, to: to + 1, text: body.join("\n") }));
}

// Compares the source now with the source kept when the round started. Returns the files that
// changed, the runs of lines no recorded edit explains, and recorded edits whose text is not in
// their file (a slip to fix before finishing).
export function checkRound(paths, round, changes) {
  const file = manifestFile(paths, round.id);
  if (!existsSync(file)) {
    throw new Error("page-edits: this round kept no source (it was started by another tool or its files were removed); start a new round");
  }
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const root = manifest.root;
  const now = new Set(roundFiles(root));
  const names = [...new Set([...Object.keys(manifest.files), ...now])].sort();
  const edits = changes.flatMap((change) => change.edits.map((edit) => ({ ...edit, n: change.n })));
  const result = { root, changedFiles: [], unexplained: [], editsNotFound: [] };
  for (const name of names) {
    const keptSum = manifest.files[name];
    const before = keptSum ? readFileSync(join(paths.kept, keptSum), "utf8") : "";
    const after = now.has(name) ? readFileSync(join(root, name), "utf8") : "";
    if (keptSum && now.has(name) && hash(after) === keptSum) continue;
    const { removed, added } = diffLines(before, after);
    const mine = edits.filter((edit) => edit.file === name);
    for (const edit of mine) {
      if ((edit.after && !after.includes(edit.after)) || (!edit.after && edit.before && !before.includes(edit.before))) {
        result.editsNotFound.push({ change: edit.n, file: name, text: (edit.after || edit.before).slice(0, 200) });
      }
    }
    if (removed.length === 0 && added.length === 0) continue;
    result.changedFiles.push(name);
    const oldSpans = mine.flatMap((edit) => linesOf(before, edit.before));
    const newSpans = mine.flatMap((edit) => linesOf(after, edit.after));
    const loose = {
      removed: runs(removed.filter((line) => !within(oldSpans, line)), before.split("\n")),
      added: runs(added.filter((line) => !within(newSpans, line)), after.split("\n")),
    };
    if (loose.removed.length || loose.added.length) {
      result.unexplained.push({ file: name, new: !keptSum, deleted: !now.has(name), ...loose });
    }
  }
  for (const edit of edits) {
    if (!names.includes(edit.file)) result.editsNotFound.push({ change: edit.n, file: edit.file, text: "(the file is not part of the site's source)" });
  }
  return result;
}
