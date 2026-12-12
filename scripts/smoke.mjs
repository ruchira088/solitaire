// Boots the built bundle in real Chrome and checks the game actually works.
//
// Why: `npm test` covers the pure modules by design — game, cards, layout, storage —
// which leaves render.ts, input.ts, animation.ts and main.ts, well over half the
// source, gated by nothing but the type checker. Everything those files can get wrong
// is invisible to tsc: a canvas that never paints, a listener wired to a button that
// no longer exists, a toolbar that silently wraps onto a second row. This is the
// cheapest net that catches that class.
//
//     npm run build && npm run smoke
//
// It serves dist/ with Vite's preview server on a free port, so it exercises the
// bundle that actually deploys rather than the dev server's module graph. That is
// also why every assertion goes through the DOM: there is no /src/*.ts to import in a
// production build, so nothing here may reach into the app's modules. Interactions
// are driven from the toolbar for the same reason — no canvas coordinates, which
// would be fragile across viewports.
//
// Deliberately not a vitest file: vitest.config.ts scopes `npm test` to the pure
// suite, and mixing a browser run into it would put Chrome on the path of every
// `npm test`.

import { chromium } from "playwright-core";
import { preview } from "vite";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** System Chrome, wherever this is running — a mac desktop or a CI runner.
 *  playwright-core downloads no browsers, which is the whole point of `-core`. */
function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `no system Chrome found. Tried:\n  ${candidates.join("\n  ")}\nSet CHROME_PATH to override.`,
    );
  }
  return found;
}

if (!existsSync(join(root, "dist", "index.html"))) {
  throw new Error("dist/index.html is missing — run `npm run build` first");
}

const failures = [];
let checks = 0;

function check(label, ok, detail = "") {
  checks++;
  if (ok) {
    console.log(`  ok    ${label}`);
  } else {
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
    failures.push(label);
  }
}

const server = await preview({ root, preview: { port: 0 } });
const base = server.resolvedUrls?.local?.[0];
if (!base) throw new Error("vite preview did not report a local url");

const browser = await chromium.launch({
  executablePath: findChrome(),
  // Hosted runners vary on whether the sandbox can start; it buys nothing here, where
  // the only page loaded is our own bundle off localhost.
  args: process.env.CI ? ["--no-sandbox", "--disable-dev-shm-usage"] : [],
});

/** Anything the page logs as an error, or throws, fails the run. A broken image, a
 *  dead import or an exception in the frame loop all surface here. */
function watch(page, where) {
  const seen = [];
  page.on("pageerror", (e) => seen.push(`${where}: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") seen.push(`${where}: ${m.text()}`); });
  return seen;
}

try {
  // ---- desktop -------------------------------------------------------------
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const logged = watch(page, "desktop");

  await page.goto(base, { waitUntil: "networkidle" });
  check("the page boots and shows the start overlay", await page.isVisible("#start-btn"));

  await page.click("#start-btn");
  await page.waitForTimeout(2500); // the opening deal is animated

  // The single most valuable assertion here: the canvas has actually painted cards.
  // Card faces are the only near-white thing on screen — the felt is dark green in
  // either theme — so counting light pixels distinguishes "dealt a board" from "drew
  // nothing at all", which is what a broken render path looks like.
  const white = await page.evaluate(() => {
    const c = document.getElementById("board");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let light = 0, total = 0;
    for (let i = 0; i < d.length; i += 4 * 97) { // stride: a sample, not every pixel
      total++;
      if (d[i] > 200 && d[i + 1] > 200 && d[i + 2] > 200) light++;
    }
    return light / total;
  });
  check(
    "the canvas painted a dealt board",
    white > 0.05 && white < 0.95,
    `${(white * 100).toFixed(1)}% of sampled pixels are card-white`,
  );

  // The regression this file exists for: at 1280 the bar must stay on one row.
  check(
    "the toolbar fits on one row at 1280x820",
    !(await page.evaluate(() => document.getElementById("toolbar").classList.contains("needs-toggle"))),
  );

  const moves = () => page.textContent("#stat-moves");
  const disabled = (sel) => page.evaluate((s) => document.querySelector(s).disabled, sel);

  check("a fresh game starts at zero moves", (await moves()) === "0");
  check("undo starts disabled", await disabled("#btn-undo"));

  // Hash of sampled canvas pixels: enough to tell "the picture moved" from "the
  // picture is stale", which is the failure mode main.ts's paint gate can cause.
  const canvasSig = () => page.evaluate(() => {
    const c = document.getElementById("board");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let h = 2166136261;
    for (let i = 0; i < d.length; i += 4 * 31) {
      h ^= d[i] + d[i + 1] * 3 + d[i + 2] * 7;
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  });

  // A full round trip through game -> layout -> render, driven from the toolbar so no
  // canvas coordinates are involved: buying a ✦ stack is a counted move and adds a
  // board column.
  const sigBefore = await canvasSig();
  await page.click("#btn-add-stack");
  await page.waitForTimeout(500);
  check("buying a ✦ stack counts a move", (await moves()) === "1", `moves = ${await moves()}`);
  // main.ts only repaints when something marked the board dirty. A missed invalidate
  // leaves the player looking at a board that no longer matches the game.
  check("the board repaints after a move", (await canvasSig()) !== sigBefore);
  check("undo is enabled after a move", !(await disabled("#btn-undo")));

  await page.click("#btn-undo");
  await page.waitForTimeout(500);
  check("undo takes the move back", (await moves()) === "0", `moves = ${await moves()}`);

  // Anything that would throw away a game in progress asks first, and every way of
  // saying no — or of hitting the key again — leaves the game exactly where it was.
  const dealNow = () => new URL(page.url()).searchParams.get("deal");
  const confirmUp = () => page.isVisible("#confirm-panel");
  await page.click("#btn-add-stack");
  await page.waitForTimeout(500);
  const dealAtStake = dealNow();
  await page.click("#btn-new");
  check("New Game asks before abandoning a game in progress", await confirmUp());
  check(
    "…with Keep playing as the safe default",
    await page.evaluate(() => document.activeElement?.id === "confirm-keep"),
  );
  await page.keyboard.press("n");
  await page.waitForTimeout(300);
  check("a second N lands on the question, not the game", (await confirmUp()) && dealNow() === dealAtStake);
  const confirmTabbed = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab");
    confirmTabbed.push(await page.evaluate(() => document.activeElement?.id ?? ""));
  }
  check(
    "Tab stays inside the confirmation",
    confirmTabbed.every((id) => id === "" || id === "confirm-keep" || id === "confirm-go"),
    confirmTabbed.join(" -> "),
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check(
    "Escape keeps the game",
    !(await confirmUp()) && dealNow() === dealAtStake && (await moves()) === "1",
    `${await moves()} moves, deal ${dealNow()}`,
  );
  await page.keyboard.press("w");
  check("W asks too", await confirmUp());
  await page.click("#confirm-keep");
  await page.click("#btn-restart");
  check(
    "Restart asks too, naming what it will do",
    (await confirmUp()) && (await page.textContent("#confirm-go")) === "Restart",
  );
  await page.click("#confirm-go");
  await page.waitForTimeout(800);
  check(
    "confirming does it",
    !(await confirmUp()) && dealNow() === dealAtStake && (await moves()) === "0",
    `${await moves()} moves, deal ${dealNow()}`,
  );
  await page.click("#btn-new");
  await page.waitForTimeout(800);
  check("an untouched deal is replaced without asking", !(await confirmUp()) && dealNow() !== dealAtStake);
  await page.waitForTimeout(1500); // the deal is still landing, and 📅 ignores a busy board

  // The daily deal is wired end to end: it deals, and it puts its code in the address.
  await page.click("#btn-daily");
  await page.waitForTimeout(800);
  check(
    "the daily deal deals and marks itself active",
    /[?&]deal=/.test(page.url()) &&
      (await page.evaluate(() => document.getElementById("btn-daily").classList.contains("is-active"))),
    page.url(),
  );

  // Both dialogs, including the Escape path that runs ahead of the drag cancel.
  await page.click("#btn-stats");
  await page.waitForTimeout(300);
  check("the stats dialog opens", await page.isVisible("#stats-panel"));
  const archive = await page.evaluate(() => {
    const cells = [...document.querySelectorAll(".archive-day")];
    return { count: cells.length, today: cells.filter((c) => c.classList.contains("is-today")).length };
  });
  check("the daily archive shows four weeks with today marked",
    archive.count === 28 && archive.today === 1, `${archive.count} cells, ${archive.today} marked today`);

  // Regression: the dialog claims aria-modal="true", so it has to behave like it.
  // `boardHasKeys` used to gate only the arrows, Space, F and the digits, which let
  // the single letters straight through — `n` behind an open dialog dealt a new game
  // and left the panel sitting over it reporting the record it had just abandoned.
  const dealBeforeN = new URL(page.url()).searchParams.get("deal");
  await page.keyboard.press("n");
  await page.waitForTimeout(600);
  check(
    "a board shortcut doesn't fire through the open stats dialog",
    new URL(page.url()).searchParams.get("deal") === dealBeforeN && (await page.isVisible("#stats-panel")),
    `deal ${dealBeforeN} -> ${new URL(page.url()).searchParams.get("deal")}`,
  );

  // The other half of modality: Tab used to walk out of the panel straight into the
  // toolbar behind it, so for anyone driving the page by keyboard it wasn't modal at
  // all. #app is inerted while the dialog is up, which also hides it from a reader.
  await page.evaluate(() => document.getElementById("stats-close").focus());
  const tabbed = [];
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press("Tab");
    tabbed.push(await page.evaluate(() => document.activeElement?.id ?? ""));
  }
  check(
    "Tab stays inside the modal dialog",
    tabbed.every((id) => id === "" || id === "stats-reset" || id === "stats-close"),
    tabbed.join(" -> "),
  );

  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  check("Escape closes the stats dialog", !(await page.isVisible("#stats-panel")));

  // Tooltips are custom, not `title` — a leftover `title` would put the browser's
  // grey box up next to ours. Undo's tip ends in a shortcut, drawn as a key chip.
  check("no button still carries a native title", await page.evaluate(() =>
    document.querySelectorAll("button[title], [data-tip][title]").length === 0));
  await page.hover("#btn-undo");
  await page.waitForTimeout(600);
  check("hovering a button shows the tooltip", await page.isVisible("#tooltip"));
  check("the tooltip shows the tip with its shortcut as a key",
    (await page.textContent("#tooltip")).includes("Undo last move") &&
      (await page.textContent("#tooltip kbd")) === "Ctrl+Z",
    await page.textContent("#tooltip"));
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  check("leaving the button hides the tooltip", !(await page.isVisible("#tooltip")));

  // The theme button cycles a registry rather than flipping a boolean, so this
  // asserts it moved to *a different* theme, not to one particular one.
  const themeNow = () => page.evaluate(() => document.body.dataset.theme);
  const themeBefore = await themeNow();
  await page.click("#btn-theme");
  await page.waitForTimeout(300);
  check("the theme button moves to another theme", (await themeNow()) !== themeBefore,
    `${themeBefore} -> ${await themeNow()}`);
  check("every theme in the cycle is reachable and repaints", await page.evaluate(async () => {
    const seen = new Set();
    const btn = document.getElementById("btn-theme");
    for (let i = 0; i < 12; i++) {
      seen.add(document.body.dataset.theme);
      btn.click();
      await new Promise((r) => setTimeout(r, 60));
      if (seen.has(document.body.dataset.theme) && seen.size > 1) break;
    }
    return seen.size >= 3;
  }), "expected the cycle to visit at least 3 themes");

  // ---- keyboard play ----
  // Focus the canvas rather than clicking it: a click would put the keyboard cursor
  // away again, and might land on the stock.
  await page.focus("#board");
  const spoken = () => page.textContent("#a11y-status");
  check("the live region exists for screen readers", await page.evaluate(() =>
    document.getElementById("a11y-status")?.getAttribute("aria-live") === "polite"));
  check("nothing is announced before a key is pressed", (await spoken()) === "");

  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(200);
  check("an arrow key wakes the cursor and announces where it is", (await spoken()).length > 0, await spoken());

  // A whole move played from the keyboard: column 1 up to the stock, then draw.
  await page.keyboard.press("1");
  await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp"); // column 1 sits under the stock
  await page.waitForTimeout(150);
  const beforeDraw = await moves();
  await page.keyboard.press("Space");
  await page.waitForTimeout(400);
  check("space draws from the stock", (await spoken()).startsWith("drew"), await spoken());
  check("the keyboard draw counted as a move", (await moves()) !== beforeDraw, `${beforeDraw} -> ${await moves()}`);

  await page.keyboard.press("1");
  await page.waitForTimeout(150);
  await page.keyboard.press("Space");
  await page.waitForTimeout(200);
  check("space picks a card up", (await spoken()).startsWith("picked up"), await spoken());
  await page.keyboard.press("Escape");
  await page.waitForTimeout(200);
  check("escape puts it back down", (await spoken()) === "put down", await spoken());

  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);

  // Regression (review): the board must not swallow Space/Enter from a focused
  // control, or every toolbar button becomes unusable by keyboard.
  const movesPreEnter = await moves();
  await page.click("#btn-add-stack");
  await page.waitForTimeout(400);
  await page.focus("#btn-undo");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
  check("Enter still activates a focused toolbar button", (await moves()) === movesPreEnter,
    `${movesPreEnter} -> ${await moves()}`);

  // Regression (review): F must not reach into the face-down stock.
  await page.focus("#board");
  await page.keyboard.press("1");
  await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp"); // column 1 sits under the stock
  await page.waitForTimeout(150);
  await page.keyboard.press("f");
  await page.waitForTimeout(300);
  check("F is refused on the stock", (await spoken()).includes("draw the card first"), await spoken());

  // ...and the other half of that bargain: once nothing is happening, it must stop
  // drawing. Counting real drawImage calls, since an idle loop that repaints an
  // identical frame is invisible to a pixel hash. Update this deliberately if the
  // board ever gains something that animates continuously.
  const idleDraws = await page.evaluate(async () => {
    const ctx = document.getElementById("board").getContext("2d");
    const orig = ctx.drawImage.bind(ctx);
    let n = 0;
    ctx.drawImage = (...a) => { n++; return orig(...a); };
    await new Promise((r) => setTimeout(r, 1000));
    ctx.drawImage = orig;
    return n;
  });
  check("an idle board stops drawing entirely", idleDraws === 0, `${idleDraws} card draws in 1s while idle`);

  // ---- the solver ----
  // An answer at all is the check: the worker has to start, the search has to finish,
  // and the answer has to come back. Whether it is a move or one of the three reasons
  // there isn't one depends on the deal, so it isn't asserted.
  const HINT_ANSWER = /Try:|winnable, but|No move from here|Couldn't find a winning line|Already won/;
  await page.click("#btn-hint");
  check("asking for a hint disables the button while it thinks",
    await page.evaluate(() => document.getElementById("btn-hint").disabled));
  await page.waitForFunction(
    () => !document.getElementById("toast").textContent.includes("Looking"),
    null,
    { timeout: 30000 },
  );
  const verdict = await page.textContent("#toast");
  check("the solver returns an answer", HINT_ANSWER.test(verdict), verdict);

  // ---- a shared win ----
  // What the Share button copies now opens on the sender's result rather than straight
  // into a deal, so the numbers have to survive the round trip through the URL. The
  // second assertion matters as much: accepting the challenge must leave no `win=`
  // behind, or a mid-game reload would greet the player with a stale score to beat.
  await page.goto(`${base}?deal=DWLVHU&win=527-154-278&animate=off`, { waitUntil: "load" });
  const challenge = await page.evaluate(() => ({
    shown: !document.getElementById("challenge").hidden,
    score: document.getElementById("challenge-score").textContent,
    time: document.getElementById("challenge-time").textContent,
    moves: document.getElementById("challenge-moves").textContent,
    deal: document.getElementById("challenge-deal").textContent,
    title: document.querySelector(".start-title").textContent,
  }));
  check(
    "a shared win opens on the score to beat",
    challenge.shown &&
      challenge.score === "527" &&
      challenge.time === "4:38" &&
      challenge.moves === "154" &&
      challenge.deal.startsWith("Deal DWLVHU · Draw 1") &&
      challenge.title === "Can you beat 527?",
    JSON.stringify(challenge),
  );
  // The fast pass rates the deal under the overlay, and the card fills it in late.
  const rated = await page
    .waitForFunction(() => /· ★[★☆]{2} (Easy|Medium|Hard)$/.test(document.getElementById("challenge-deal").textContent), null, {
      timeout: 15000,
    })
    .then(() => true, () => false);
  check("the challenge card says how hard the deal is", rated, await page.textContent("#challenge-deal"));
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  check(
    "accepting it plays that deal and drops the result from the address bar",
    /[?&]deal=DWLVHU/.test(page.url()) && !/win=/.test(page.url()),
    page.url(),
  );
  // The dead-board check below runs on every deal; on this one, which was won for
  // 527, it must have nothing to say.
  await page.waitForTimeout(1500);
  check("a live deal shows no warning",
    await page.evaluate(() => document.getElementById("toast").hidden));

  // The challenge outlives the start screen: it is filed the moment the link opens, and
  // the stats dialog lists it with the score to beat and a way back to the board.
  await page.click("#btn-stats");
  const filed = await page.evaluate(() => ({
    board: document.querySelector(".challenge-board")?.textContent,
    standing: document.querySelector(".challenge-standing")?.textContent,
  }));
  check(
    "the challenge is kept in the stats dialog",
    filed.board === "Deal DWLVHU · Draw 1" && filed.standing?.startsWith("527 to beat"),
    JSON.stringify(filed),
  );
  await page.keyboard.press("Escape");

  // A *deep* search, specifically. Seed 8 can't be decided inside the fast budget, so
  // asking about it escalates to the 2M-node pass — several thousand levels down, on a
  // worker thread. That is exactly where the search used to die: it recursed once per
  // move, and a worker's stack is smaller than the main thread's, which is smaller than
  // Node's. The verdict above never reached that depth, so a stack overflow shipped
  // green locally and only failed in CI. The search keeps its own stack now, which is
  // why this can hold.
  await page.goto(`${base}?deal=8&draw=1&animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  await page.click("#btn-hint");
  await page.waitForFunction(
    () => !document.getElementById("toast").textContent.includes("Looking"),
    null,
    { timeout: 120000 },
  );
  const deepVerdict = await page.textContent("#toast");
  check("a search deep enough to escalate still returns an answer",
    HINT_ANSWER.test(deepVerdict), deepVerdict);

  // ---- 🏠 sends cards home ----
  // Deal I shows three aces, and the sweep sends a fourth card after them that only
  // becomes playable once one of those has gone — so 4, not 3, is what shows the button
  // follows the chain rather than taking one snapshot of the tops. Moves stand in for
  // the foundations, which aren't in the DOM: every card home is exactly one move.
  await page.goto(`${base}?deal=I&draw=1&animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  await page.waitForFunction(() => !document.getElementById("btn-home").disabled, null, { timeout: 10000 });
  await page.click("#btn-home");
  // Undo is greyed for exactly the sweep's duration (boardBusy), so it coming back is
  // the sweep ending — 🏠 alone can't say, being disabled both mid-sweep and after.
  const swept = await page.waitForFunction(
    () => document.getElementById("stat-moves").textContent !== "0" &&
      !document.getElementById("btn-undo").disabled,
    null,
    { timeout: 10000 },
  ).then(() => true, () => false);
  check("🏠 sends every card it can to the foundations, and hands the board back",
    swept && (await moves()) === "4", `${await moves()} moves`);
  check("…leaving 🏠 disabled with nothing left to send", await disabled("#btn-home"));

  // ---- the dead-board warning ----
  // Seed 27 (deal R) can't be won from the first card, and the fast pass proves it in
  // a few thousand nodes. Nothing is pressed: the warning has to arrive on its own,
  // and then leave on its own when the player takes a rescue that changes the rules —
  // Easy mode here — since the claim was about the rules it was made under.
  await page.goto(`${base}?deal=R&draw=1&animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  const warned = await page
    .waitForFunction(
      () => {
        const t = document.getElementById("toast");
        return !t.hidden && t.textContent.includes("can't be won");
      },
      null,
      { timeout: 15000 },
    )
    .then(() => true, () => false);
  check("a dead deal warns without being asked", warned, await page.textContent("#toast"));
  await page.click("#btn-easy");
  await page.waitForTimeout(500);
  check("turning on Easy mode takes the warning down",
    warned && (await page.evaluate(() => document.getElementById("toast").hidden)));

  // ---- showing a winning line ----
  // The warning only claims the deal could have been won once a search of its opening
  // has proved it, and only then offers to show how. Deal R is dead from the first
  // card, so its warning has to say *that* — with no offer — rather than pretend. The
  // replay itself is run on a board that is dead *now* but whose deal can be won: deal
  // R's position under deal X's seed (33), which the fast pass solves at once.
  // parseGameState doesn't tie a board to its seed, so the save is legal; it is built
  // by buying a ✦ stack (the one toolbar move) and dropping it.
  await page.click("#btn-easy"); // back off: the warning returns
  const verdictR = await page
    .waitForFunction(() => document.getElementById("toast-text").textContent.includes("not even from the start"), null, {
      timeout: 15000,
    })
    .then(() => true, () => false);
  check("on a deal dead from the start, the warning says so", verdictR, await page.textContent("#toast"));
  check("…and offers no solution, having none",
    await page.evaluate(() => document.getElementById("toast-action").hidden));

  await page.click("#btn-add-stack");
  const deadSave = await page.evaluate(() => localStorage.getItem("solitaire-game"));
  // Written from a page still behind its start overlay: leaving a page in play saves
  // its game on the way out (visibilitychange), which would overwrite this one.
  await page.goto(`${base}?animate=off`, { waitUntil: "load" });
  await page.evaluate((raw) => {
    const saved = JSON.parse(raw);
    saved.state.seed = 33;
    saved.state.spares = [];
    saved.state.history = [];
    localStorage.setItem("solitaire-game", JSON.stringify(saved));
  }, deadSave);
  await page.goto(`${base}?animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  const offered = await page
    .waitForFunction(() => !document.getElementById("toast-action").hidden, null, { timeout: 15000 })
    .then(() => true, () => false);
  check("on a deal that could have been won, the warning says so and offers to show how",
    offered && (await page.textContent("#toast-text")).includes("could have been won"),
    await page.textContent("#toast"));
  await page.click("#toast-action");
  check("showing a solution asks first — it abandons the game", await page.isVisible("#confirm-panel"));
  await page.click("#confirm-go");
  const playing = await page
    .waitForFunction(() => document.getElementById("toast-text").textContent.startsWith("▶ Playing"), null, {
      timeout: 15000,
    })
    .then(() => true, () => false);
  await page.waitForTimeout(3000);
  const replayMoves = Number(await moves());
  check("…and on a winnable deal, plays the line out", playing && replayMoves > 3,
    `${replayMoves} moves after 3s; ${await page.textContent("#toast")}`);
  check("the board is locked while it plays", await disabled("#btn-undo"));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  check("Escape stops it and hands back the same deal, fresh",
    (await moves()) === "0" && /[?&]deal=X\b/.test(page.url()), `${await moves()} moves, ${page.url()}`);
  check("nothing it did was saved as the player's game",
    await page.evaluate(() => localStorage.getItem("solitaire-game") === null));

  // ---- going back to where it could still be won ----
  // The same dead board, but with deal X's opening one undo behind it. Winnability only
  // shrinks along a game, so the rewind search names that position: "undo your last
  // move", and a button that does it. The opening is captured as the undo snapshot a
  // first move leaves behind — buying a ✦ stack, the one toolbar move.
  await page.click("#btn-add-stack");
  const opening = await page.evaluate(() => JSON.parse(localStorage.getItem("solitaire-game")).state.history[0]);
  await page.goto(`${base}?animate=off`, { waitUntil: "load" }); // behind the overlay: no save on leaving
  await page.evaluate(([raw, snap]) => {
    const saved = JSON.parse(raw);
    saved.state.seed = 33;
    saved.state.spares = [];
    saved.state.history = [snap];
    localStorage.setItem("solitaire-game", JSON.stringify(saved));
  }, [deadSave, opening]);
  await page.goto(`${base}?animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  const back = await page
    .waitForFunction(() => document.getElementById("toast-action").textContent === "↶ Undo 1", null, { timeout: 15000 })
    .then(() => true, () => false);
  check("a dead board says how far back it could still be won, and offers to go there",
    back && (await page.textContent("#toast-text")).includes("undo your last move and it can still be won"),
    await page.textContent("#toast"));
  check("…alongside the replay, when the deal could have been won",
    (await page.textContent("#toast-action-2")) === "▶ See how" && (await page.isVisible("#toast-action-2")));
  await page.click("#toast-action");
  await page.waitForTimeout(300);
  check("going back undoes to that position and says it can be won",
    (await moves()) === "0" && (await page.textContent("#toast-text")).startsWith("↶ Back 1 move"),
    `${await moves()} moves; ${await page.textContent("#toast")}`);
  check("…and Redo can walk forward again", !(await disabled("#btn-redo")));
  check("back at the deal, there's no game in progress left to resume",
    await page.evaluate(() => localStorage.getItem("solitaire-game") === null));

  // ---- Vegas ----
  // A link names its rules, the money takes the score's slot, and V turns the rules
  // off again while the deal is untouched — dropping them from the address with it.
  await page.goto(`${base}?deal=X&vegas=1&animate=off`, { waitUntil: "load" });
  await page.click("#start-btn");
  await page.waitForSelector("#start-overlay", { state: "detached" });
  const vegas = await page.evaluate(() => ({
    label: document.getElementById("stat-score-label").textContent,
    score: document.getElementById("stat-score").textContent,
  }));
  check("a Vegas link plays under Vegas, showing the stake",
    vegas.label === "Vegas" && vegas.score === "−$52" && /vegas=1/.test(page.url()), JSON.stringify(vegas));
  check("no ★ rating under Vegas", await page.isHidden("#brand-deal"));
  await page.keyboard.press("v");
  check("V turns it off before the first move",
    (await page.textContent("#stat-score-label")) === "Score" && !/vegas=/.test(page.url()), page.url());
  check("the ★ rating comes back with Vegas off",
    await page.waitForSelector("#brand-deal:not([hidden])", { timeout: 5000 }).then(() => true, () => false));
  await page.evaluate(() => localStorage.removeItem("solitaire-vegas"));

  // ---- auto-complete, and undo pressed into it ------------------------------
  // Regression, and the reason `boardBusy()` exists. The sweep's loop *is* the
  // `onDone` of the flight it just launched, and `animator.clear()` drops callbacks;
  // `doUndo` checked only `busy` and `celebration.active`, so an undo mid-sweep threw
  // that callback away and left `autoCompleting` latched on for good — which, through
  // the same flag, killed every pointer and key for the rest of the game. The board
  // below is A..J home with the queens and kings still out, so resuming it starts the
  // sweep; Ctrl+Z is fired into the middle of it and the win still has to arrive.
  await page.goto(base, { waitUntil: "load" });
  await page.evaluate(() => {
    // Written out rather than built through the app: a production bundle has no
    // /src/*.ts to import. It is the same eight-card finish `win.png` is shot from,
    // and parseGameState is what would reject it if it ever stopped being a legal board.
    const up = (id) => id + 52;
    const state = {
      seed: 7, drawCount: 1, easy: false, moves: 114, score: 908,
      stock: [], waste: [],
      foundations: [0, 1, 2, 3].map((s) => Array.from({ length: 11 }, (_, r) => up(s * 13 + r))),
      tableau: [[up(11)], [up(24)], [up(37)], [up(50)], [up(12)], [up(25)], [up(38), up(51)]],
      spares: [],
    };
    localStorage.setItem("solitaire-game", JSON.stringify({ v: 2, elapsed: 60000, state }));
  });
  // Plain `base`, never a `?deal=`: one naming a different layout makes the boot rule
  // discard the save. The resume label is what proves it was picked up.
  await page.goto(base, { waitUntil: "load" });
  check(
    "the auto-complete board resumed rather than dealing fresh",
    (await page.textContent(".start-title")) === "Resume game",
    await page.textContent(".start-title"),
  );
  await page.click("#start-btn");
  await page.waitForTimeout(450); // the sweep is under way — 8 cards at 150ms each
  check("undo is disabled while the board auto-completes", await disabled("#btn-undo"));
  await page.keyboard.press("Control+z"); // past the disabled button, straight at doUndo
  await page.waitForFunction(
    () => !document.getElementById("win-overlay").hidden,
    null,
    { timeout: 15000 },
  ).catch(() => {});
  check("undo during auto-complete doesn't strand the sweep",
    await page.isVisible("#win-panel"));
  // Seed 7's opening takes the fast pass ~63k nodes for a 559-move line: real
  // backtracking, settled quickly — medium.
  check("the win panel says how hard the deal was",
    (await page.textContent("#win-difficulty")) === "★★☆ Medium deal" && (await page.isVisible("#win-difficulty")),
    await page.textContent("#win-difficulty"));
  check("the toolbar showed the same rating during play",
    (await page.textContent("#brand-deal")) === "★★☆ Medium deal" && (await page.isVisible("#brand-deal")),
    await page.textContent("#brand-deal"));

  // ---- offline ----
  // The worker registering is the load-bearing bit: register() rejects silently in the
  // app (offline play is a bonus, never a requirement), so nothing else would notice a
  // worker that stopped parsing.
  const sw = await page.evaluate(async () => {
    const r = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((res) => setTimeout(() => res(null), 8000)),
    ]);
    if (!r) return { active: false, cached: 0 };
    const names = (await caches.keys()).filter((n) => n.startsWith("solitaire-"));
    const cache = names.length ? await caches.open(names[0]) : null;
    return { active: !!r.active, caches: names.length, cached: cache ? (await cache.keys()).length : 0 };
  });
  check("the service worker registers and precaches", sw.active && sw.cached > 50,
    `active=${sw.active} caches=${sw.caches} entries=${sw.cached}`);

  check("no console errors on desktop", logged.length === 0, logged.join(" | "));
  await page.close();

  // ---- following the system theme -----------------------------------------
  // A fresh profile has no saved theme, so it follows the OS — and keeps following
  // it when the OS setting changes, without a reload.
  const themed = await browser.newPage({ colorScheme: "light", viewport: { width: 1000, height: 700 } });
  const themedLogged = watch(themed, "theme");
  await themed.goto(base, { waitUntil: "load" });
  const lightTheme = await themed.evaluate(() => document.body.dataset.theme);
  await themed.emulateMedia({ colorScheme: "dark" });
  await themed
    .waitForFunction(() => document.body.dataset.theme === "dark", null, { timeout: 3000 })
    .catch(() => undefined); // the check below reports what it found
  const darkTheme = await themed.evaluate(() => document.body.dataset.theme);
  check("an unset theme follows the OS, live", lightTheme === "light" && darkTheme === "dark",
    `${lightTheme} → ${darkTheme}`);
  check("no console errors with the theme page", themedLogged.length === 0, themedLogged.join("; "));
  await themed.close();

  // ---- phone portrait ------------------------------------------------------
  // The vertical layout is a separate code path in layout.ts, so it gets its own boot.
  const phone = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const phoneLogged = watch(phone, "phone");
  await phone.goto(base, { waitUntil: "networkidle" });
  await phone.click("#start-btn");
  await phone.waitForTimeout(2500);
  const phoneWhite = await phone.evaluate(() => {
    const c = document.getElementById("board");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let light = 0, total = 0;
    for (let i = 0; i < d.length; i += 4 * 97) {
      total++;
      if (d[i] > 200 && d[i + 1] > 200 && d[i + 2] > 200) light++;
    }
    return light / total;
  });
  check(
    "the phone-portrait board paints",
    phoneWhite > 0.05 && phoneWhite < 0.95,
    `${(phoneWhite * 100).toFixed(1)}% card-white`,
  );
  check("no console errors on phone", phoneLogged.length === 0, phoneLogged.join(" | "));
  await phone.close();
} finally {
  await browser.close();
  await server.httpServer.close();
}

if (failures.length) {
  console.error(`\n${failures.length} of ${checks} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nall ${checks} smoke checks passed`);
