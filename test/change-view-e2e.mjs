#!/usr/bin/env node
// The change view in a real browser: numbered outlines on each changed spot, the corner list, a card
// per number (from the keyboard too), the picture of a spot taken before an edit, a change nobody
// asked for marked in words as well as colour, and marks that follow the page as it changes.
//
// Playwright is not a dependency of page-edits: point PAGE_EDITS_PLAYWRIGHT_FROM at a folder whose
// node_modules has it. Without it this WARNs and exits 0.
//
//   PAGE_EDITS_PLAYWRIGHT_FROM=<folder> node test/change-view-e2e.mjs [screenshot.png]

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendChange, appendFinished, appendPictureRequest, appendRound, changePaths, pictureFile, readChanges,
} from "../change-store.mjs";
import { createHandler } from "../vite-plugin.mjs";

let chromium;
try {
  const from = process.env.PAGE_EDITS_PLAYWRIGHT_FROM;
  ({ chromium } = from ? createRequire(join(from, "package.json"))("playwright") : await import("playwright"));
} catch {
  console.log("WARN page-edits change view e2e skipped: Playwright not found (set PAGE_EDITS_PLAYWRIGHT_FROM)");
  process.exit(0);
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Plan a site visit</title>
<style>
  body { margin: 0; font-family: system-ui, sans-serif; color: #1d1d1f; background: #f6f6f3; }
  main { max-width: 860px; margin: 0 auto; padding: 32px 24px 64px; }
  .plans { display: grid; grid-template-columns: 1fr; gap: 12px; margin: 24px 0; }
  .plan { background: #fff; border: 1px solid #d9d9de; border-radius: 10px; padding: 16px; }
  #book { font: inherit; font-weight: 600; padding: 10px 18px; border-radius: 8px; border: 0; background: #1f5f4a; color: #fff; }
  .help { margin-top: 24px; font-size: 14px; }
</style></head>
<body><main>
  <h1>Plan a site visit</h1>
  <p>Pick a plan and we’ll confirm a date within two working days.</p>
  <section class="plans" aria-label="Plans">
    <article class="plan"><h2>Walkthrough</h2><p>One hour on site with a quality lead.</p></article>
    <article class="plan"><h2>Readiness review</h2><p>A half day reviewing records and floor practice.</p></article>
    <article class="plan"><h2>Mock inspection</h2><p>A full day, run the way an inspector would run it.</p></article>
  </section>
  <p id="cta"><button id="book" type="button">Book a visit</button></p>
  <p class="help">Questions? Call the visits team on 0800 555 0134.</p>
</main>
<script type="module" src="/__page-edits/client.js"></script></body></html>`;

const root = mkdtempSync(join(tmpdir(), "page-edits-change-view-e2e-"));
const inbox = join(root, ".page-edits/notes.jsonl");
const paths = changePaths(inbox);
const handler = createHandler({ root, storeFile: inbox, site: "change-view-e2e" });
const server = createServer((req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/" || path === "/pricing") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(PAGE);
  }
  return handler(req, res, () => ((res.statusCode = 404), res.end()));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

let passes = 0;
const pass = (label) => {
  passes += 1;
  console.log(`  PASS  ${label}`);
};
const waitFor = async (check, what, ms = 15000) => {
  const until = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
// WCAG contrast of two computed colours, "rgb(r, g, b)".
const luminance = (rgb) => {
  const [r, g, b] = rgb.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 820 } });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector("[data-page-edits]")?.shadowRoot);

  // The session starts a round and asks for a picture of the plans before changing their layout.
  appendRound(paths, root);
  const id = appendPictureRequest(paths, { page: "/", anchor: { selector: ".plans" } });
  await waitFor(() => existsSync(pictureFile(paths, id)), "the page to take the picture");
  const svg = readFileSync(pictureFile(paths, id), "utf8");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+"/);
  assert.match(svg, /Walkthrough/);
  assert.match(svg, /Mock inspection/);
  assert.doesNotMatch(svg, /<script|onclick=|class="plan"/);
  pass("asked for a picture, the open page draws the spot as it is into an SVG the dev server keeps");

  // The session edits: the button's words, the plans' layout, what the button does; and a slip.
  await page.evaluate(() => {
    document.getElementById("book").textContent = "Book your visit";
    document.querySelector(".plans").style.gridTemplateColumns = "repeat(3, 1fr)";
    document.querySelector(".help").style.fontSize = "15px";
  });
  appendChange(paths, { kind: "words", before: "Book a visit", now: "Book your visit", asked: "make the button warmer", anchor: { text: "Book your visit" } });
  appendChange(paths, {
    kind: "layout", before: "The three plans were stacked, one above the other.", now: "The three plans sit side by side in one row.",
    asked: "put the three plans next to each other", anchor: { selector: ".plans" }, picture: `${id}.svg`,
  });
  appendChange(paths, {
    kind: "behaviour", on: "Book your visit", before: "It took you to a separate booking page.",
    now: "It opens a short form right here, asking for your email.", asked: "booking should happen on this page", anchor: { text: "Book your visit" },
  });
  appendChange(paths, {
    kind: "layout", askedFor: false, before: "The line about questions was in small type.", now: "The line about questions is a little larger.",
    anchor: { text: "Questions? Call the visits team" },
  });
  appendChange(paths, { kind: "words", page: "/pricing", before: "Plans", now: "Your plans", asked: "say whose plans", anchor: { text: "Your plans" } });

  const shadow = (fn, arg) => page.evaluate(([body, a]) => new Function("r", "a", body)(document.querySelector("[data-page-edits]").shadowRoot, a), [fn, arg]);
  await waitFor(() => shadow("return r.querySelectorAll('.badge:not([hidden])').length === 4"), "four numbers on this page");
  const list = page.getByRole("button", { name: /^What changed · 5 changes$/ });
  await list.waitFor();
  assert.equal(await shadow("return r.querySelector('.closing').textContent"), "Still checking whether anything else changed.");
  pass("each changed spot on this page gets an outline and a number; the list says it is still checking");

  const badges = await shadow(`return [...r.querySelectorAll('.badge')].filter(b => !b.hidden).map(b => {
    const q = b.getBoundingClientRect(); return { text: b.textContent, label: b.getAttribute('aria-label'), left: q.left, right: q.right, top: q.top, bottom: q.bottom, w: q.width, h: q.height };
  })`);
  // Asked changes come first in the list, so the one on another page is 4 and the unasked one 5.
  assert.deepEqual(badges.map((b) => b.text), ["1", "2", "3", "5 !"]);
  assert.match(badges[3].label, /^Change 5, not asked for, layout\. Open its card$/);
  for (const b of badges) assert.ok(b.w >= 24 && b.h >= 24, `number ${b.text} is at least 24 by 24`);
  const [one, , three] = badges;
  assert.ok(one.right <= three.left || three.right <= one.left, "two numbers on one spot sit side by side");
  pass("numbers are 24px targets, never stacked on each other, and the unasked one reads \"not asked for\", not colour alone");

  const outlines = await shadow(`return [...r.querySelectorAll('.mark')].filter(m => !m.hidden).map(m => getComputedStyle(m).borderTopStyle)`);
  assert.deepEqual(outlines, ["solid", "solid", "solid", "dashed"]);
  const colours = await shadow(`return [...r.querySelectorAll('.badge:not([hidden])')].map(b => [getComputedStyle(b).color, getComputedStyle(b).backgroundColor])`);
  for (const [fg, bg] of colours) assert.ok(contrast(fg, bg) >= 4.5, `number text ${fg} on ${bg}`);
  const warnText = await shadow(`const k = r.querySelector('.change-item.unasked .kind'); return [getComputedStyle(k).color, getComputedStyle(r.querySelector('.surface.list')).backgroundColor]`);
  assert.ok(contrast(...warnText) >= 4.5, `"not asked for" text ${warnText[0]}`);
  pass("an unasked change's outline is dashed as well as orange; numbers and warning text meet 4.5:1");

  // Keyboard: Tab to the list, open change 2, read its card, close it, land back where we were.
  await page.locator("h1").click();
  let focused = "";
  for (let i = 0; i < 12 && focused !== "2"; i += 1) {
    await page.keyboard.press("Tab");
    focused = await shadow("return r.activeElement?.dataset?.changeN ?? ''");
  }
  assert.equal(focused, "2", "Tab reaches change 2 in the corner list");
  await page.keyboard.press("Enter");
  const card = page.getByRole("dialog", { name: "Change 2 · Layout" });
  await card.waitFor();
  assert.equal(await shadow("return r.activeElement?.textContent"), "Change 2 · Layout");
  const text = await card.innerText();
  assert.match(text, /BEFORE\s+The three plans were stacked, one above the other\./i);
  assert.match(text, /NOW\s+The three plans sit side by side in one row\./i);
  assert.match(text, /YOU ASKED\s+“put the three plans next to each other”/i);
  const picture = card.getByRole("img", { name: /^How this spot looked before: The three plans were stacked/ });
  await picture.waitFor();
  await waitFor(() => picture.evaluate((img) => img.complete && img.naturalWidth > 0), "the picture to load");
  assert.ok(await shadow("return r.querySelector('.mark.current') !== null"));
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "hidden" });
  assert.equal(await shadow("return r.activeElement?.dataset?.changeN"), "2");
  pass("from the keyboard: Enter opens the card on its title, with the picture of before; Escape returns focus to the list");

  await page.getByRole("button", { name: "Change 3, on click. Open its card" }).click();
  const click = await page.getByRole("dialog", { name: "Change 3 · On click" }).innerText();
  assert.match(click, /WHEN YOU CLICK\s+“Book your visit”\s+BEFORE\s+It took you to a separate booking page\.\s+NOW\s+It opens a short form/i);
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByRole("button", { name: "Change 4: Words “Plans” now reads “Your plans” (on the page /pricing)" }).click();
  const away = page.getByRole("dialog", { name: "Change 4 · Words" });
  assert.match(await away.innerText(), /This change is on the page \/pricing\./);
  assert.equal(await away.getByRole("link", { name: "Go to that page" }).getAttribute("href"), "/pricing");
  await page.keyboard.press("Escape");
  pass("a number opens its card; a behaviour card says what happens on click; a change on another page says where it is");

  await page.getByRole("button", { name: "Hide marks" }).click();
  assert.equal(await shadow("return r.querySelectorAll('.badge:not([hidden])').length"), 0);
  await page.getByRole("button", { name: "Show marks" }).click();
  assert.equal(await shadow("return r.querySelectorAll('.badge:not([hidden])').length"), 4);
  pass("the marks can be hidden and shown again; the list stays");

  // A hot update replaces the button: its marks find it again.
  const before = await shadow("return r.querySelector('[data-mark-n=\"1\"]').style.top");
  await page.evaluate(() => {
    const cta = document.getElementById("cta");
    cta.style.marginTop = "80px";
    cta.innerHTML = '<button id="book" type="button">Book your visit</button>';
  });
  await waitFor(async () => (await shadow("return r.querySelector('[data-mark-n=\"1\"]').style.top")) !== before, "the number to follow");
  pass("when the page re-renders, the outlines find their spots again");

  appendFinished(paths);
  await waitFor(
    async () => (await shadow("return r.querySelector('.closing').textContent")) === "One change was not asked for. It is marked with ! on the page. Keep it or undo it?",
    "the closing line",
  );
  assert.equal(readChanges(paths).round.finished, true);
  pass("once the round is finished, the list ends by naming the change nobody asked for");

  const dark = await browser.newContext({ viewport: { width: 1180, height: 820 }, colorScheme: "dark" });
  try {
    const night = await dark.newPage();
    await night.goto(url);
    const inDark = (body) => night.evaluate((b) => new Function("r", b)(document.querySelector("[data-page-edits]")?.shadowRoot), body);
    // A fresh page still says "Book a visit" (the first page's edit was made in that page alone), so
    // only the plans and the questions line are found: one ordinary number and the unasked one.
    await waitFor(async () => (await inDark("return r ? r.querySelectorAll('.badge:not([hidden])').length : 0")) === 2, "numbers in dark mode");
    const pairs = await inDark(`const s = (el) => getComputedStyle(el);
      const panel = s(r.querySelector('.surface.list')).backgroundColor;
      return [...[...r.querySelectorAll('.badge:not([hidden])')].map(b => [s(b).color, s(b).backgroundColor]),
        [s(r.querySelector('.change-item.unasked .kind')).color, panel], [s(r.querySelector('.closing')).color, panel],
        [s(r.querySelector('.change-item .summary')).color, panel]];`);
    for (const [fg, bg] of pairs) assert.ok(contrast(fg, bg) >= 4.5, `dark mode: ${fg} on ${bg}`);
    pass("in dark mode the numbers, the warning words and the summaries keep 4.5:1");
  } finally {
    await dark.close();
  }

  const shot = process.argv[2];
  if (shot) {
    await page.evaluate(() => {
      const cta = document.getElementById("cta");
      cta.style.marginTop = "";
    });
    await page.waitForTimeout(400);
    await page.getByRole("button", { name: "Change 2, layout. Open its card" }).click();
    await page.evaluate(() => scrollTo(0, 0));
    await page.waitForTimeout(400);
    await page.screenshot({ path: shot });
  }
  await context.close();
} finally {
  await browser.close();
  server.close();
}
console.log(`page-edits change view e2e: ${passes} passed`);
