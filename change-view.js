// page-edits — the change view, the in-page half. After a session applies comments or rulings, the
// page marks each changed spot with a thin outline and a small number, lists the changes in the
// corner, and opens a card per number: Before, Now and You asked, in plain words, with a picture of
// the old version when the layout changed. The page itself always shows Now.
//
// It lives in the comment box's shadow root, so the app never touches it. Every number is a button
// in the corner list too, so the whole view works from the keyboard; outlines never take clicks.
// A change nobody asked for carries "!" and the words "not asked for", never colour alone.
//
// It also takes the pictures: when the session asks for one (before it edits a spot), the open page
// draws that spot into an SVG and hands it to the dev server.

import { closingLine, describeChange, normalizeText, rankAnchor } from "/__page-edits/changes.mjs";

const BASE = "/__page-edits";
const POLL_MS = 1500;
const MARKS_KEY = "page-edits:marks-hidden";
const SKIP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "HEAD", "META", "LINK"]);
const BLOCKS = new Set(["P", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "TD", "TH", "SECTION", "ARTICLE", "MAIN", "NAV", "HEADER", "FOOTER", "FORM", "BODY"]);

const STYLE = `
  .marks { --mark: #2847d8; --mark-fg: #ffffff; --warn: #b45309; --warn-fg: #ffffff; }
  .surface { --warn: #b45309; }
  .mark { position: fixed; pointer-events: none; border: 2px solid var(--mark); border-radius: 4px;
    outline: 2px solid rgba(255,255,255,.92); outline-offset: 0; }
  .mark.unasked { border-style: dashed; border-color: var(--warn); }
  .mark.current { border-width: 3px; }
  .badge { position: fixed; min-width: 24px; min-height: 24px; padding: 0 6px; border-radius: 12px;
    border: 2px solid #ffffff; background: var(--mark); color: var(--mark-fg); font-weight: 700; font-size: 12px;
    line-height: 20px; display: inline-flex; align-items: center; justify-content: center; gap: 2px; }
  .badge.unasked { background: var(--warn); color: var(--warn-fg); }
  .badge:focus-visible { outline: 3px solid var(--mark); outline-offset: 2px; }
  .badge.unasked:focus-visible { outline-color: var(--warn); }
  .mark[hidden], .badge[hidden] { display: none; }
  .changes { border-bottom: 1px solid var(--line); }
  .changes-head { display: flex; align-items: center; gap: 6px; padding: 4px 6px 0 0; }
  .changes-head > button { border: 0; background: transparent; }
  .changes-toggle { flex: 1; text-align: left; font-weight: 600; min-height: 36px; }
  .marks-toggle { color: var(--accent); text-decoration: underline; min-height: 28px; }
  .change-list { list-style: none; margin: 0; padding: 0 10px; max-height: min(40vh, 320px); overflow: auto; }
  .change-list li { padding: 0; border-top: 1px solid var(--line); }
  .change-item { width: 100%; display: grid; grid-template-columns: auto 1fr; gap: 2px 8px; align-items: start;
    text-align: left; border: 0; border-radius: 6px; background: transparent; padding: 8px 2px; }
  .change-item:hover { background: var(--line); }
  .change-item .badge-inline { grid-row: span 2; min-width: 24px; height: 24px; padding: 0 6px; border-radius: 12px;
    display: inline-flex; align-items: center; justify-content: center; font-weight: 700; font-size: 12px;
    background: var(--accent); color: var(--accent-fg); }
  .change-item.unasked .badge-inline { background: var(--warn); color: var(--bg); }
  .change-item .kind { font-weight: 600; }
  .change-item.unasked .kind { color: var(--warn); }
  .change-item .summary { color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
  .closing { margin: 0; padding: 8px 10px 10px; font-weight: 600; }
  .closing.unasked { color: var(--warn); }
  .card { width: min(380px, calc(100vw - 24px)); max-height: calc(100vh - 24px); overflow: auto; padding: 12px 14px 14px;
    right: calc(min(340px, 100vw - 24px) + 24px); bottom: 12px; }
  @media (max-width: 760px) { .card { right: 12px; left: 12px; width: auto; max-height: 70vh; } }
  .card-head { display: flex; align-items: start; gap: 8px; }
  .card h2 { flex: 1; margin: 0; font-size: 15px; font-weight: 700; }
  .card h2:focus { outline: none; }
  .card h2:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .card .flag { margin: 6px 0 0; color: var(--warn); font-weight: 600; }
  .card .where { margin: 6px 0 0; color: var(--muted); }
  .card .where a { color: var(--accent); }
  .card dl { margin: 10px 0 0; display: grid; gap: 8px; }
  .card dt { font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  .card dd { margin: 2px 0 0; overflow-wrap: anywhere; }
  .card figure { margin: 12px 0 0; }
  .card figcaption { font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin-bottom: 4px; }
  .card figure img { display: block; max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: 6px; background: #ffffff; }
  @media (prefers-color-scheme: dark) {
    .marks { --mark: #8ea2ff; --mark-fg: #10132a; --warn: #f0b54a; --warn-fg: #1f1300; }
    .surface { --warn: #f0b54a; }
  }
`;

const pageOf = (path) => String(path ?? "/").split(/[?#]/)[0] || "/";
const here = () => location.pathname;
const onThisPage = (change) => {
  const page = pageOf(change.page);
  return page === here() || (page === "/" && /\/index\.html?$/.test(here()));
};
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// --- finding a spot on the page ---------------------------------------------------------------

function contextOf(el) {
  let block = el;
  while (block && block !== document.body && !BLOCKS.has(block.tagName)) block = block.parentElement;
  return (block ?? el).textContent ?? "";
}

// The elements holding the words that no child of theirs also holds, in document order. A subtree
// without the words is skipped whole.
function tightest(want, host) {
  const found = [];
  const visit = (el, depth) => {
    if (el === host || SKIP.has(el.tagName)) return;
    if (!normalizeText(el.textContent).toLowerCase().includes(want)) return;
    const before = found.length;
    for (const child of el.children) visit(child, depth + 1);
    if (found.length === before) found.push({ el, depth });
  };
  if (document.body) visit(document.body, 0);
  return found;
}

// A text anchor inside one text node is outlined tightly, by a range over those words.
function rangeFor(el, text) {
  const words = normalizeText(text).split(" ").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(words.join("[\\s\\u00a0]+"), "i");
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const match = pattern.exec(node.data);
    if (match) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      return range;
    }
  }
  return null;
}

export function findSpot(anchor, host) {
  if (!anchor) return { status: "missing" };
  let candidates;
  if (anchor.selector) {
    let list = [];
    try {
      list = [...document.querySelectorAll(anchor.selector)].filter((el) => !host.contains(el));
    } catch {
      return { status: "missing" };
    }
    candidates = list.map((el) => ({ el, depth: 0 }));
  } else {
    candidates = tightest(normalizeText(anchor.text).toLowerCase(), host);
  }
  const ranked = rankAnchor(
    candidates.map(({ el, depth }) => ({ text: el.textContent ?? "", context: contextOf(el), depth })),
    anchor,
  );
  if (ranked.index < 0) return { status: "missing" };
  const el = candidates[ranked.index].el;
  if (el.getClientRects().length === 0) return { status: "hidden", el };
  const range = anchor.text && !anchor.selector ? rangeFor(el, anchor.text) : null;
  return { status: ranked.status, el, range };
}

// --- pictures of a spot before it is edited -----------------------------------------------------

const PROPS = [
  "display", "position", "top", "right", "bottom", "left", "float", "clear", "box-sizing", "visibility", "opacity",
  "width", "height", "min-width", "min-height", "max-width", "max-height",
  "margin-top", "margin-right", "margin-bottom", "margin-left", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
  "border-top-style", "border-right-style", "border-bottom-style", "border-left-style",
  "border-top-color", "border-right-color", "border-bottom-color", "border-left-color",
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "background-color", "background-image", "color", "font-family", "font-size", "font-weight", "font-style", "line-height",
  "letter-spacing", "text-align", "text-transform", "text-decoration-line", "white-space", "word-break", "overflow-wrap",
  "vertical-align", "list-style-type", "object-fit", "overflow-x", "overflow-y",
  "flex-direction", "flex-wrap", "justify-content", "align-items", "align-content", "align-self",
  "flex-grow", "flex-shrink", "flex-basis", "order", "row-gap", "column-gap",
  "grid-template-columns", "grid-template-rows", "grid-auto-flow", "grid-column-start", "grid-column-end",
  "grid-row-start", "grid-row-end", "fill", "stroke", "stroke-width",
];
const DROP = new Set(["SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "AUDIO", "SOURCE", "TRACK"]);
const SVG_NS = "http://www.w3.org/2000/svg";

function styleText(source, top) {
  const computed = getComputedStyle(source);
  const parts = [];
  for (const prop of PROPS) {
    let value = computed.getPropertyValue(prop);
    if (!value) continue;
    if (prop === "position" && (value === "fixed" || value === "sticky")) value = value === "fixed" ? "absolute" : "relative";
    if (prop === "background-image" && /url\(/.test(value)) continue;
    parts.push(`${prop}:${value}`);
  }
  if (top) parts.push("position:relative", "top:0", "left:0", "margin:0");
  return parts.join(";");
}

function imageData(img) {
  try {
    const box = img.getBoundingClientRect();
    const scale = Math.min(2, devicePixelRatio || 1);
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(box.width * scale));
    canvas.height = Math.max(1, Math.round(box.height * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } catch {
    return null; // an image from another site, or not loaded: a plain box stands in
  }
}

function cloneForPicture(source, budget, withImages, top = false) {
  if (source.nodeType === Node.TEXT_NODE) return document.createTextNode(source.data);
  if (source.nodeType !== Node.ELEMENT_NODE || DROP.has(source.tagName.toUpperCase())) return null;
  if (budget.left <= 0) return null;
  budget.left -= 1;
  const computed = getComputedStyle(source);
  if (computed.display === "none") return null;
  const isSvg = source.namespaceURI === SVG_NS;
  let copy;
  if (!isSvg && (source.tagName === "IMG" || source.tagName === "CANVAS" || source.tagName === "VIDEO")) {
    const data = withImages ? (source.tagName === "CANVAS" ? safe(() => source.toDataURL("image/png")) : imageData(source)) : null;
    copy = document.createElement(data ? "img" : "div");
    if (data) copy.setAttribute("src", data);
    if (source.getAttribute("alt")) copy.setAttribute("alt", source.getAttribute("alt"));
    copy.setAttribute("style", `${styleText(source, top)}${data ? "" : ";background-color:#e6e6eb"}`);
    return copy;
  }
  copy = isSvg ? document.createElementNS(SVG_NS, source.localName) : document.createElement(source.localName);
  for (const { name, value } of [...source.attributes]) {
    const lower = name.toLowerCase();
    if (lower.startsWith("on") || lower === "style" || lower === "class" || lower === "id" || /^\s*javascript:/i.test(value)) continue;
    if (!isSvg && (lower === "href" || lower === "src" || lower === "srcset" || lower === "action" || lower === "formaction")) continue;
    if (isSvg && (lower === "href" || lower === "xlink:href") && !value.startsWith("#")) continue;
    try {
      copy.setAttribute(name, value);
    } catch {
      // a name the copy cannot carry: drop it
    }
  }
  if (source.tagName === "INPUT") copy.setAttribute("value", source.value ?? "");
  if (source.tagName === "TEXTAREA") copy.textContent = source.value ?? "";
  if (source.tagName === "OPTION" && source.selected) copy.setAttribute("selected", "");
  copy.setAttribute("style", styleText(source, top));
  if (source.tagName !== "TEXTAREA") {
    for (const child of source.childNodes) {
      const part = cloneForPicture(child, budget, withImages);
      if (part) copy.appendChild(part);
    }
  }
  return copy;
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

function backgroundOf(el) {
  for (let node = el; node; node = node.parentElement) {
    const color = getComputedStyle(node).backgroundColor;
    if (color && color !== "transparent" && !/rgba\(.*,\s*0\)$/.test(color)) return color;
  }
  return "#ffffff";
}

export function drawPicture(el, { withImages = true, budget = 1500 } = {}) {
  const box = el.getBoundingClientRect();
  const width = Math.max(1, Math.ceil(box.width));
  const height = Math.max(1, Math.ceil(box.height));
  const frame = document.createElement("div");
  frame.setAttribute("style", `width:${width}px;height:${height}px;overflow:hidden;background-color:${backgroundOf(el)}`);
  const copy = cloneForPicture(el, { left: budget }, withImages, true);
  if (copy) frame.appendChild(copy);
  const body = new XMLSerializer().serializeToString(frame);
  return `<svg xmlns="${SVG_NS}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="100%" height="100%">${body}</foreignObject></svg>`;
}

// --- the view ------------------------------------------------------------------------------------

export function mountChangeView({ root, host, panel, announce, onContent }) {
  const style = document.createElement("style");
  style.textContent = STYLE;
  root.prepend(style);

  const marks = document.createElement("div");
  marks.className = "marks";
  style.after(marks);

  const section = document.createElement("section");
  section.className = "changes";
  section.hidden = true;
  section.setAttribute("aria-label", "What changed");
  section.innerHTML = `
    <div class="changes-head"><button type="button" class="changes-toggle" aria-expanded="true"></button>
      <button type="button" class="marks-toggle"></button></div>
    <ol class="change-list"></ol><p class="closing"></p>`;
  panel.prepend(section);
  const toggle = section.querySelector(".changes-toggle");
  const marksToggle = section.querySelector(".marks-toggle");
  const list = section.querySelector(".change-list");
  const closing = section.querySelector(".closing");

  const card = document.createElement("div");
  card.className = "surface card";
  card.hidden = true;
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "false");
  card.setAttribute("aria-labelledby", "page-edits-card-title");
  panel.after(card);

  let view = { round: null, changes: [] };
  let signature = "";
  let spots = new Map(); // n → found spot
  let openN = null;
  let opener = null;
  let current = null;
  let marksHidden = safe(() => localStorage.getItem(MARKS_KEY) === "1") ?? false;
  const taking = new Set();
  let announcedRound = null;

  const hasContent = () => Boolean(view.round);

  function locateAll() {
    spots = new Map();
    for (const change of view.changes) {
      spots.set(change.n, onThisPage(change) ? findSpot(change.anchor, host) : { status: "elsewhere" });
    }
  }

  function rectOf(spot) {
    if (!spot?.el || !spot.el.isConnected) return null;
    const rect = (spot.range && spot.range.getBoundingClientRect().width > 0 ? spot.range : spot.el).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return null;
    if (rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) return null;
    return rect;
  }

  function badgeLabel(change) {
    const { kind } = describeChange(change);
    return `Change ${change.n}${change.askedFor ? "" : ", not asked for"}, ${kind.toLowerCase()}. Open its card`;
  }

  // One outline and one number per change, made when the list changes and only moved after that,
  // so a scroll never replaces a button under the pointer or the keyboard.
  let drawn = [];
  function buildMarks() {
    const focused = root.activeElement?.dataset?.markN;
    marks.replaceChildren();
    drawn = [];
    if (!view.round) return;
    for (const change of view.changes) {
      const outline = document.createElement("div");
      outline.className = `mark${change.askedFor ? "" : " unasked"}`;
      const badge = document.createElement("button");
      badge.type = "button";
      badge.className = `badge${change.askedFor ? "" : " unasked"}`;
      badge.textContent = change.askedFor ? String(change.n) : `${change.n} !`;
      badge.dataset.markN = String(change.n);
      badge.setAttribute("aria-label", badgeLabel(change));
      badge.addEventListener("click", () => openCard(change.n, badge));
      drawn.push({ n: change.n, outline, badge });
    }
    // Every outline first, then every number, so no outline is drawn across a number.
    marks.append(...drawn.map((d) => d.outline), ...drawn.map((d) => d.badge));
    placeMarks();
    if (focused) marks.querySelector(`[data-mark-n="${focused}"]`)?.focus({ preventScroll: true });
  }

  // Off-screen and hidden spots have no number to tab to; the corner list reaches every change.
  // Numbers on the same spot sit side by side, never one on top of another.
  function placeMarks() {
    const taken = new Map();
    for (const { n, outline, badge } of drawn) {
      const rect = marksHidden ? null : rectOf(spots.get(n));
      outline.hidden = badge.hidden = !rect;
      if (!rect) continue;
      outline.classList.toggle("current", current === n);
      outline.style.cssText = `left:${rect.left - 4}px;top:${rect.top - 4}px;width:${rect.width + 8}px;height:${rect.height + 8}px`;
      const spot = `${Math.round(rect.left)}:${Math.round(rect.top)}`;
      const shift = taken.get(spot) ?? 0;
      taken.set(spot, shift + Math.max(24, badge.getBoundingClientRect().width) + 4);
      // Above the outline's corner, so the number never covers what changed; below it at the top edge.
      const above = rect.top - 4 - 26;
      badge.style.left = `${Math.min(Math.max(4, rect.left - 4 + shift), innerWidth - 40)}px`;
      badge.style.top = `${above >= 4 ? above : Math.min(rect.bottom + 6, innerHeight - 28)}px`;
    }
  }

  let frame = 0;
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(() => ((frame = 0), placeMarks()));
  };
  // At most one look every 150 ms while the page keeps changing (a hot update, an animation).
  let relocate = 0;
  const scheduleLocate = () => {
    if (relocate) return;
    relocate = setTimeout(() => {
      relocate = 0;
      locateAll();
      schedule();
    }, 150);
  };

  function renderList() {
    const focusedN = root.activeElement?.dataset?.changeN;
    section.hidden = !view.round;
    if (!view.round) return;
    const count = view.changes.length;
    toggle.textContent = `What changed · ${count === 1 ? "1 change" : `${count} changes`}`;
    marksToggle.textContent = marksHidden ? "Show marks" : "Hide marks";
    marksToggle.hidden = count === 0;
    list.replaceChildren(
      ...view.changes.map((change) => {
        const { kind, summary } = describeChange(change);
        const li = document.createElement("li");
        const item = document.createElement("button");
        item.type = "button";
        item.className = `change-item${change.askedFor ? "" : " unasked"}`;
        item.dataset.changeN = String(change.n);
        const badge = document.createElement("span");
        badge.className = "badge-inline";
        badge.setAttribute("aria-hidden", "true");
        badge.textContent = change.askedFor ? String(change.n) : `${change.n} !`;
        const title = document.createElement("span");
        title.className = "kind";
        title.textContent = `${kind}${change.askedFor ? "" : " · not asked for"}`;
        const line = document.createElement("span");
        line.className = "summary";
        const away = onThisPage(change) ? "" : ` (on the page ${pageOf(change.page)})`;
        line.textContent = clip(`${summary}${away}`, 140);
        const label = document.createElement("span");
        label.className = "sr";
        label.textContent = `Change ${change.n}: `;
        item.append(badge, label, title, line);
        item.addEventListener("click", () => openCard(change.n, item));
        li.append(item);
        return li;
      }),
    );
    closing.textContent = closingLine(view);
    closing.className = `closing${view.round.finished && view.changes.some((c) => !c.askedFor) ? " unasked" : ""}`;
    if (focusedN) list.querySelector(`[data-change-n="${focusedN}"]`)?.focus({ preventScroll: true });
  }

  function openCard(n, from) {
    const change = view.changes.find((c) => c.n === n);
    if (!change) return;
    openN = n;
    opener = from ?? null;
    current = n;
    const { title, parts } = describeChange(change);
    card.replaceChildren();
    const head = document.createElement("div");
    head.className = "card-head";
    const h2 = document.createElement("h2");
    h2.id = "page-edits-card-title";
    h2.tabIndex = -1;
    h2.textContent = `Change ${title.replace(/^\d+\.\s*/, `${n} · `)}`;
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Close";
    close.addEventListener("click", closeCard);
    head.append(h2, close);
    card.append(head);
    if (!change.askedFor) {
      const flag = document.createElement("p");
      flag.className = "flag";
      flag.textContent = "! Say in the chat whether to keep it or undo it.";
      card.append(flag);
    }
    const spot = spots.get(n);
    if (!onThisPage(change)) {
      const where = document.createElement("p");
      where.className = "where";
      const link = document.createElement("a");
      link.href = pageOf(change.page);
      link.textContent = "Go to that page";
      where.append(`This change is on the page ${pageOf(change.page)}. `, link);
      card.append(where);
    } else if (!spot || spot.status === "missing" || spot.status === "hidden") {
      const where = document.createElement("p");
      where.className = "where";
      where.textContent =
        spot?.status === "hidden"
          ? "This spot is not showing right now. It may be inside a closed menu or a step further on."
          : "This spot could not be found on the page, so it has no outline.";
      card.append(where);
    }
    const details = document.createElement("dl");
    for (const [label, text] of parts) {
      const dt = document.createElement("dt");
      dt.textContent = label;
      const dd = document.createElement("dd");
      dd.textContent = text;
      details.append(dt, dd);
    }
    card.append(details);
    if (change.picture) {
      const figure = document.createElement("figure");
      const caption = document.createElement("figcaption");
      caption.textContent = "How it looked before";
      const img = document.createElement("img");
      img.src = `${BASE}/before/${change.picture}`;
      img.alt = `How this spot looked before: ${change.before}`;
      figure.append(caption, img);
      card.append(figure);
    }
    card.hidden = false;
    if (spot?.el?.isConnected && spot.status !== "hidden") {
      spot.el.scrollIntoView({ block: "center", inline: "nearest", behavior: reduceMotion() ? "auto" : "smooth" });
    }
    schedule();
    h2.focus({ preventScroll: true });
  }

  function closeCard() {
    card.hidden = true;
    const n = openN;
    openN = null;
    current = null;
    schedule();
    const back = opener?.isConnected ? opener : list.querySelector(`[data-change-n="${n}"]`) ?? toggle;
    opener = null;
    back?.focus({ preventScroll: true });
  }

  card.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeCard();
    }
  });
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    list.hidden = !open;
    closing.hidden = !open;
  });
  marksToggle.addEventListener("click", () => {
    marksHidden = !marksHidden;
    safe(() => localStorage.setItem(MARKS_KEY, marksHidden ? "1" : "0"));
    renderList();
    placeMarks();
    announce(marksHidden ? "Marks hidden" : "Marks shown");
  });

  async function takePicture(request) {
    if (taking.has(request.id) || pageOf(request.page) !== here()) return;
    taking.add(request.id);
    const spot = findSpot(request.anchor, host);
    const post = (suffix, body) =>
      fetch(`${BASE}/pictures/${request.id}${suffix}`, {
        method: "POST",
        headers: { "Content-Type": "image/svg+xml", "X-Page-Edits": "1" },
        body,
      }).catch(() => null);
    if (!spot.el || spot.status === "hidden") {
      await post("/missing", "");
      return;
    }
    let svg = drawPicture(spot.el);
    if (svg.length > 3_000_000) svg = drawPicture(spot.el, { withImages: false });
    if (svg.length > 3_000_000) svg = drawPicture(spot.el, { withImages: false, budget: 300 });
    const response = await post("", svg);
    if (!response || !response.ok) taking.delete(request.id); // try again on the next look
  }

  async function poll() {
    try {
      const response = await fetch(`${BASE}/changes`, { cache: "no-store" });
      if (response.ok) {
        const next = await response.json();
        for (const request of next.pictures ?? []) void takePicture(request);
        const sig = JSON.stringify([next.round, next.changes]);
        if (sig !== signature) {
          signature = sig;
          const roundChanged = next.round?.id !== view.round?.id;
          view = { round: next.round, changes: next.changes ?? [] };
          if (roundChanged && !card.hidden) closeCard();
          locateAll();
          renderList();
          buildMarks();
          onContent();
          if (view.round && announcedRound !== `${view.round.id}:${view.round.finished}:${view.changes.length}`) {
            if (announcedRound !== null || view.changes.length) {
              const count = view.changes.length;
              announce(`${count === 1 ? "1 change is" : `${count} changes are`} marked on the page. ${closingLine(view)}`);
            }
            announcedRound = `${view.round.id}:${view.round.finished}:${view.changes.length}`;
          }
        }
      }
    } catch {
      // The dev server restarting; the next look catches up.
    }
    setTimeout(poll, POLL_MS);
  }

  addEventListener("scroll", schedule, { passive: true, capture: true });
  addEventListener("resize", schedule, { passive: true });
  addEventListener("popstate", scheduleLocate);
  new MutationObserver(scheduleLocate).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"],
  });
  poll();

  return { hasContent };
}
