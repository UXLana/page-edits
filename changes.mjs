// The change view's record, read the same way by the receiving session, the dev server and the
// page. No file system here: the page imports this file as it is.
//
// When a session applies comments or rulings to a prototype, it works in rounds. A round starts
// before the first edit (the source is kept as it was, so unasked changes can be found later), each
// change is recorded as it is made, and the round is finished once nothing in the source is left
// unexplained. The page marks the latest round's changes and lists them in its corner; the session
// gives the same list in chat. Both read their words from `listLines`, so they never disagree.
//
// Events, one JSON object per line in `changes.jsonl`, appended and never rewritten:
//   { type: "round", round, at, root }                       a round starts; its source is kept
//   { type: "change", round, uid, at, kind, page, anchor,     one change, in plain words
//     before, now, on?, asked, askedFor, note?, edits, picture? }
//   { type: "edits", round, change, edits, at }               more source edits for a change
//   { type: "picture", id, round, page, anchor, at }          the page is asked for a picture
//   { type: "picture-missing", id, at }                       the page could not find that spot
//   { type: "finished", round, at }                           nothing else changed but what is listed

export const CHANGE_FORMAT = 1;
export const KINDS = ["words", "layout", "behaviour"];
export const KIND_LABELS = { words: "Words", layout: "Layout", behaviour: "On click" };
const LIMITS = { before: 600, now: 600, on: 200, asked: 2000, page: 2000, anchorText: 300, selector: 300, near: 300 };
const PICTURE_NAME = /^[a-z0-9][a-z0-9-]{0,80}\.svg$/;

export function parseLines(text) {
  const events = [];
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // A half-written last line while another process appends: the next read has it.
    }
  }
  return events;
}

// Page text and recorded text differ in small ways: spaces, curly quotes, dashes.
export function normalizeText(text) {
  return String(text ?? "")
    .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/[\s\u00a0]+/g, " ")
    .trim();
}

// She reads layout and behaviour changes as plain sentences: no file names, ids or code words.
// Words changes quote the page, so they are not checked; her own words are never checked.
const CODE_WORDS = [
  [/\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|css|scss|sass|less|html|json|mdx?|vue|svelte|astro)\b/i, "a file name"],
  [/<\/?[a-z][\w-]*(?:[\s/>]|$)/i, "a tag"],
  [/=>|\(\)|\{\{|\}\}|::|;\s*$/, "code"],
  [/\b(?:[a-z]+[A-Z][A-Za-z]*)\b/, "a code name"],
  [/\b(?:div|span|props?|null|undefined|const|function|import|export|z-index|className)\b/, "a code word"],
  [/\b[A-Z]{1,5}(?:-[A-Z]{1,5})?-\d{2,}\b/, "an id"],
  [/#[0-9a-f]{3,8}\b/i, "a colour code"],
  [/(?:^|[\s(])(?:\.{0,2}\/)?(?:src|components|pages|styles)\//, "a path"],
];

export function codeWordsIn(text) {
  const found = [];
  for (const [pattern, what] of CODE_WORDS) {
    const match = String(text ?? "").match(pattern);
    if (match) found.push(`${what} ("${match[0].trim()}")`);
  }
  return found;
}

const isText = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
const safeRelative = (file) =>
  typeof file === "string" && file.length > 0 && file.length <= 500 && !file.startsWith("/") && !/^[a-z]:/i.test(file) &&
  !file.split(/[\\/]/).includes("..");

export function checkAnchor(anchor) {
  if (!anchor || typeof anchor !== "object") return { error: "anchor: give { text } (words on the page) or { selector }" };
  const out = {};
  if (anchor.text !== undefined) {
    if (!isText(anchor.text, LIMITS.anchorText)) return { error: `anchor.text: words on the page, up to ${LIMITS.anchorText} characters` };
    out.text = anchor.text;
  }
  if (anchor.selector !== undefined) {
    if (!isText(anchor.selector, LIMITS.selector)) return { error: "anchor.selector: a CSS selector" };
    out.selector = anchor.selector;
  }
  if (!out.text && !out.selector) return { error: "anchor: give { text } (words on the page) or { selector }" };
  if (anchor.near !== undefined) {
    if (!isText(anchor.near, LIMITS.near)) return { error: "anchor.near: words close to the spot" };
    out.near = anchor.near;
  }
  if (anchor.index !== undefined) {
    if (!Number.isInteger(anchor.index) || anchor.index < 0 || anchor.index > 999) return { error: "anchor.index: 0 for the first match" };
    out.index = anchor.index;
  }
  return { anchor: out };
}

export function checkEdits(edits) {
  if (edits === undefined) return { edits: [] };
  if (!Array.isArray(edits) || edits.length > 50) return { error: "edits: a list of { file, before, after }" };
  const out = [];
  for (const edit of edits) {
    if (!edit || typeof edit !== "object" || !safeRelative(edit.file)) return { error: "edits: each needs a file inside the site, as a relative path" };
    const before = edit.before ?? "";
    const after = edit.after ?? "";
    if (typeof before !== "string" || typeof after !== "string" || (!before && !after) || before.length + after.length > 200_000) {
      return { error: "edits: each needs the exact source text replaced (before) and its replacement (after)" };
    }
    out.push({ file: edit.file.replace(/\\/g, "/"), before, after });
  }
  return { edits: out };
}

// One change, as the session gives it. Returns { change } or { error }.
export function checkChange(fields) {
  if (!fields || typeof fields !== "object") return { error: "a change is a JSON object" };
  const kind = fields.kind;
  if (!KINDS.includes(kind)) return { error: `kind: one of ${KINDS.join(", ")}` };
  const page = fields.page ?? "/";
  if (typeof page !== "string" || !page.startsWith("/") || page.length > LIMITS.page || /[\u0000-\u001f]/.test(page)) {
    return { error: "page: the page's address, starting with /" };
  }
  for (const key of ["before", "now"]) {
    if (!isText(fields[key], LIMITS[key])) return { error: `${key}: plain words, up to ${LIMITS[key]} characters` };
  }
  if (kind === "behaviour" && !isText(fields.on, LIMITS.on)) return { error: 'on: what she clicks, in the page\'s words (for example "Book now")' };
  if (kind !== "words") {
    for (const key of ["before", "now"]) {
      const found = codeWordsIn(fields[key]);
      if (found.length) return { error: `${key}: write it in plain words for a designer, without ${found.join(", ")}` };
    }
  }
  const askedFor = fields.askedFor ?? true;
  if (typeof askedFor !== "boolean") return { error: "askedFor: true when a comment or ruling asked for it" };
  const asked = fields.asked ?? null;
  if (askedFor && !isText(asked, LIMITS.asked)) return { error: "asked: her words, quoted as she wrote them" };
  if (!askedFor && asked !== null && asked !== "") return { error: "asked: leave it out for a change nobody asked for" };
  const anchor = checkAnchor(fields.anchor);
  if (anchor.error) return anchor;
  const edits = checkEdits(fields.edits);
  if (edits.error) return edits;
  const picture = fields.picture ?? null;
  if (picture !== null && (typeof picture !== "string" || !PICTURE_NAME.test(picture))) return { error: "picture: the name `page-edits picture` printed" };
  if (fields.note !== undefined && fields.note !== null && (!Number.isInteger(fields.note) || fields.note < 1)) return { error: "note: the note's number" };
  return {
    change: {
      kind,
      page,
      anchor: anchor.anchor,
      before: fields.before,
      now: fields.now,
      ...(kind === "behaviour" ? { on: fields.on } : {}),
      asked: askedFor ? asked : null,
      askedFor,
      note: fields.note ?? null,
      edits: edits.edits,
      picture,
    },
  };
}

// The latest round, its changes numbered as the list shows them (asked first, then the ones
// nobody asked for, each in the order recorded), and the pictures the page is asked to take.
export function foldChanges(events) {
  let round = null;
  const changes = new Map();
  const pictures = new Map();
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (Number(event.format ?? 1) > CHANGE_FORMAT) continue;
    if (event.type === "round" && typeof event.round === "string") {
      round = { id: event.round, at: event.at, root: event.root ?? null, finished: false, finishedAt: null };
      changes.clear();
    } else if (event.type === "change" && round && event.round === round.id) {
      const { type, format, ...change } = event;
      changes.set(event.uid, { ...change, edits: [...(change.edits ?? [])] });
    } else if (event.type === "edits" && round && event.round === round.id && changes.has(event.change)) {
      changes.get(event.change).edits.push(...(event.edits ?? []));
    } else if (event.type === "finished" && round && event.round === round.id) {
      round.finished = true;
      round.finishedAt = event.at;
    } else if (event.type === "picture" && typeof event.id === "string") {
      pictures.set(event.id, { id: event.id, round: event.round ?? null, page: event.page, anchor: event.anchor, at: event.at, missing: false });
    } else if (event.type === "picture-missing" && pictures.has(event.id)) {
      pictures.get(event.id).missing = true;
    }
  }
  const all = [...changes.values()];
  const ordered = [...all.filter((c) => c.askedFor), ...all.filter((c) => !c.askedFor)];
  return {
    round,
    changes: ordered.map((change, i) => ({ n: i + 1, ...change })),
    pictures: [...pictures.values()],
  };
}

const quote = (text) => `“${normalizeText(text).replace(/^["']|["']$/g, "")}”`;

// What she reads about one change: a title line and its parts. Plain words only; never a file,
// an id or a note number.
export function describeChange(change) {
  const kind = KIND_LABELS[change.kind] ?? change.kind;
  const parts = [];
  if (change.kind === "words") {
    parts.push(["Before", quote(change.before)], ["Now", quote(change.now)]);
  } else if (change.kind === "behaviour") {
    parts.push(["When you click", quote(change.on)], ["Before", change.before], ["Now", change.now]);
  } else {
    parts.push(["Before", change.before], ["Now", change.now]);
  }
  parts.push(change.askedFor ? ["You asked", quote(change.asked)] : ["You asked", "Nothing. No comment asked for this."]);
  const summary =
    change.kind === "words"
      ? `${quote(change.before)} now reads ${quote(change.now)}`
      : change.kind === "behaviour"
        ? `Clicking ${quote(change.on)}: ${lowerFirst(change.now)}`
        : change.now;
  return { n: change.n, kind, title: `${change.n}. ${kind}${change.askedFor ? "" : " · not asked for"}`, summary, parts };
}

const lowerFirst = (text) => {
  const t = String(text ?? "").trim();
  return /^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t;
};

// The closing line of the list. "Nothing else changed" only once the round is finished, which the
// session can do only when every edit in the source is explained.
export function closingLine({ round, changes }) {
  if (!round) return "";
  const unasked = changes.filter((c) => !c.askedFor).length;
  if (!round.finished) return "Still checking whether anything else changed.";
  if (unasked === 0) return "Nothing else changed.";
  return unasked === 1
    ? "One change was not asked for. It is marked with ! on the page. Keep it or undo it?"
    : `${unasked} changes were not asked for. They are marked with ! on the page. Keep them or undo them?`;
}

// The same list, as lines of plain text: what the session says in chat.
export function listLines(state) {
  if (!state.round) return ["No changes recorded yet."];
  const lines = [];
  if (state.changes.length === 0) lines.push("No changes in this round.");
  for (const change of state.changes) {
    const { title, parts } = describeChange(change);
    const page = change.page && change.page !== "/" ? ` (on the page ${change.page})` : "";
    lines.push(`${title}${page}`);
    for (const [label, text] of parts) lines.push(`   ${label}: ${text}`);
  }
  lines.push(closingLine(state));
  return lines;
}

// Picks the spot an anchor names among candidates the page found, in document order. Each
// candidate: { text, context, depth } — its own text, the text of the block around it, and how deep
// it sits. Returns { index, status }: "found", "ambiguous" (several equally good and nothing to
// decide; the first is used) or "missing".
export function rankAnchor(candidates, anchor) {
  const want = normalizeText(anchor?.text ?? "").toLowerCase();
  const near = normalizeText(anchor?.near ?? "").toLowerCase();
  const scored = [];
  candidates.forEach((candidate, index) => {
    const text = normalizeText(candidate.text).toLowerCase();
    if (want && !text.includes(want)) return;
    let score = 0;
    if (want && text === want) score += 4;
    if (near && normalizeText(candidate.context).toLowerCase().includes(near)) score += 8;
    // Without words to match, length says nothing: a selector's matches keep document order.
    scored.push({ index, score, depth: want ? candidate.depth ?? 0 : 0, length: want ? text.length : 0 });
  });
  if (scored.length === 0) return { index: -1, status: "missing" };
  // The tightest element holding the words: an element whose descendant also holds them is dropped
  // by the page before ranking, so here the shorter text wins ties.
  if (Number.isInteger(anchor?.index)) {
    const chosen = scored[anchor.index];
    return chosen ? { index: chosen.index, status: "found" } : { index: -1, status: "missing" };
  }
  scored.sort((a, b) => b.score - a.score || a.length - b.length || b.depth - a.depth || a.index - b.index);
  const [best, next] = scored;
  const tie = next && next.score === best.score && next.length === best.length;
  return { index: best.index, status: tie ? "ambiguous" : "found" };
}
