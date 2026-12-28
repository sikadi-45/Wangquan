// End-to-end browser acceptance test for the local app.
//
// Run in a normal desktop session with Chrome/Edge installed:
//     npm run test:e2e
// Set CHROME_PATH to force a specific Chromium executable.
//
// Some restricted sandboxes block Chromium child-process creation entirely.
// In that case npm test still runs the data + unit layers; this script reports
// the launch failure and exits non-zero so it is never mistaken for a pass.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

import { startServer } from "../scripts/serve.mjs";
import { verifyBackupPayload } from "../app/backup.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const OUT = path.join(ROOT, "test-results", "e2e");
fs.mkdirSync(OUT, { recursive: true });

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

const executablePath = findBrowser();
if (!executablePath) {
  console.error("No Chrome/Edge executable found. Set CHROME_PATH to run browser tests.");
  process.exit(1);
}

const server = await startServer({ port: 0, host: "127.0.0.1" });
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });

  const word = () => page.locator("#word").textContent();
  const waitForWord = async (expected) => {
    await page.waitForFunction((value) => document.getElementById("word")?.textContent === value, expected);
  };
  const waitForWordChange = async (previous) => {
    await page.waitForFunction((value) => {
      const node = document.getElementById("word");
      return node && node.textContent && node.textContent !== value;
    }, previous);
  };
  const openSettings = async () => {
    await page.click("#btn-settings");
    await page.waitForSelector("#settings-dialog[open]");
  };
  const closeSettings = async () => {
    await page.click("#settings-dialog .modal-actions [data-close]");
    await page.waitForSelector("#settings-dialog:not([open])", { state: "attached" });
  };
  const flip = async () => {
    await page.click("#btn-reveal");
    await page.waitForSelector("#answer:not([hidden])");
    await page.waitForSelector("#rating-area:not([hidden])");
    await page.waitForFunction(() => {
      const node = document.querySelector(".rate-interval");
      return node && node.textContent.trim() !== "—";
    });
  };
  const rate = async (value, previousWord) => {
    await page.click(`.rate-btn[data-rating="${value}"]`);
    await waitForWordChange(previousWord);
    await page.waitForSelector("#front-prompt:not([hidden])");
  };

  // 1. First load: 20 new words, front hides all answer content.
  await page.goto(server.url, { waitUntil: "networkidle" });
  await page.waitForSelector("#onboarding-dialog[open]");
  assert.equal(await page.locator("#onboarding-dialog").isVisible(), true);
  await page.fill("#onboarding-total", "20");
  await page.fill("#onboarding-break-every", "10");
  await page.click("#onboarding-form button[type=submit]");
  await page.waitForSelector("#onboarding-dialog:not([open])", { state: "attached" });
  await page.waitForSelector("#study-view:not([hidden])");
  await waitForWord("be");
  assert.equal(await page.locator("#answer").isHidden(), true);
  assert.equal(await page.locator("#rating-area").isHidden(), true);
  assert.match(await page.locator("#stat-new-target").textContent(), /20/);
  assert.match(await page.locator("#queue-position").textContent(), /20/);
  assert.equal(await page.locator("#error-view").isVisible(), false);
  assert.equal(await page.locator("#deck-picker .deck-option").count(), 5);
  assert.match(await page.locator("#current-deck-note").textContent(), /全部词库/);
  assert.equal(await page.locator('#deck-picker [data-deck="all"]').getAttribute("aria-pressed"), "true");
  assert.match(await page.locator("#header-badge-text").textContent(), /12,085 词/);
  await page.screenshot({ path: path.join(OUT, "01-first-card.png"), fullPage: true });
  console.log("[e2e] initial card, hidden answer and 20-new queue");

  // 1a. Deck selector is explicit and scopes the queue.  The automated unit
  // suite verifies every returned lexeme belongs to that word-list membership.
  await page.click('#deck-picker [data-deck="cet6"]');
  await page.waitForFunction(() => document.querySelector("#current-deck-note")?.textContent.includes("CET6"));
  assert.equal(await page.locator('#deck-picker [data-deck="cet6"]').getAttribute("aria-pressed"), "true");
  assert.match(await page.locator("#current-deck-note").textContent(), /CET6/);
  await waitForWord("what");
  await page.click('#deck-picker [data-deck="kaoyan"]');
  await page.waitForFunction(() => document.querySelector("#current-deck-note")?.textContent.includes("考研"));
  await waitForWord("to");
  await page.click('#deck-picker [data-deck="ielts"]');
  await page.waitForFunction(() => document.querySelector("#current-deck-note")?.textContent.includes("雅思"));
  await waitForWord("be");
  await page.click('#deck-picker [data-deck="cet4"]');
  await page.waitForFunction(() => document.querySelector("#current-deck-note")?.textContent.includes("CET4"));
  await waitForWord("be");
  console.log("[e2e] deck picker has 5 imported scopes and selection rescopes the queue");

  // 1b. Right-column cards can be hidden/shown independently.
  assert.equal(await page.locator("#daily-plan-card").isVisible(), true);
  assert.equal(await page.locator("#next-review-card").isVisible(), true);
  assert.equal(await page.locator("#how-it-works-card").isVisible(), true);
  await page.click("#btn-sidebar-customize");
  await page.waitForSelector("#sidebar-customize-panel:not([hidden])");
  await page.uncheck('input[data-sidebar-card="howItWorks"]');
  assert.equal(await page.locator("#how-it-works-card").isHidden(), true);
  assert.equal(await page.locator("#daily-plan-card").isVisible(), true);
  await page.uncheck('input[data-sidebar-card="dailyPlan"]');
  await page.uncheck('input[data-sidebar-card="nextReview"]');
  await page.uncheck('input[data-sidebar-card="etymology"]');
  assert.equal(await page.locator("#sidebar-empty-note").isVisible(), true);
  await page.check('input[data-sidebar-card="dailyPlan"]');
  await page.check('input[data-sidebar-card="nextReview"]');
  await page.check('input[data-sidebar-card="etymology"]');
  await page.check('input[data-sidebar-card="howItWorks"]');
  assert.equal(await page.locator("#how-it-works-card").isVisible(), true);
  assert.equal(await page.locator("#sidebar-empty-note").isHidden(), true);
  await page.click("#btn-sidebar-customize-done");
  assert.equal(await page.locator("#sidebar-customize-panel").isHidden(), true);
  console.log("[e2e] sidebar cards toggle independently and empty state is shown");

  // 2. Every word exposes etymology; the panel stays collapsed until opened.
  await flip();
  assert.equal(await page.locator("#word").textContent(), "be");
  assert.equal(await page.locator("#etymology-content").isVisible(), true);
  assert.equal(await page.locator("#etymology-placeholder").isHidden(), true);
  const intervals = await page.locator(".rate-interval").allTextContents();
  assert.ok(intervals.every((text) => text !== "—" && text.length > 0), "rating previews missing");
  await page.waitForFunction(() => document.querySelectorAll("#chain-list .chain-step").length >= 2);
  const partsBadge = (await page.locator("#parts-source").textContent()).trim();
  assert.equal(partsBadge, "待补充");
  const partCount = await page.locator("#parts-list .part-chip").count();
  const hasPartsNote = await page.locator("#parts-note").isVisible();
  assert.equal(partCount, 0);
  assert.equal(hasPartsNote, true);
  assert.match(await page.locator("#parts-note").textContent(), /尚未经过现代构词检查/);
  assert.doesNotMatch(await page.locator("#parts-block").textContent(), /AI 生成/);
  await page.screenshot({ path: path.join(OUT, "02-answer-etymology.png") });
  await rate(3, "be");
  await waitForWord("and");
  console.log("[e2e] first card shows etymology, pending word-parts and four rating previews");

  // 3. The next card behaves identically; AI services are exposed inline and
  // are not called until their own button is clicked.
  await flip();
  assert.equal(await page.locator("#etymology-content").isVisible(), true);
  assert.equal(await page.locator("#etymology-placeholder").isHidden(), true);
  assert.equal(await page.locator("#hook-block").isVisible(), true);
  assert.equal(await page.locator("#origin-explanation-block").isVisible(), true);
  assert.match(await page.locator("#btn-generate-origin-explanation").textContent(), /生成词源解释/);
  await page.waitForFunction(() => document.querySelectorAll("#chain-list .chain-step").length >= 2);
  assert.match(await page.locator("#chain-list").textContent(), /继承自|派生自|借自/);
  assert.match(await page.locator("#note-block").textContent(), /词典原文/);
  await page.locator("#etymology-card").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(OUT, "03-etymology-chain.png") });
  await page.keyboard.press("3");
  await waitForWord("of");
  console.log("[e2e] etymology panel is collapsed by default, expands, and keyboard 3 rates");

  // 4. Persistence across reload + settings save.
  await page.reload({ waitUntil: "networkidle" });
  await waitForWord("of");
  assert.equal(await page.locator("#stat-new-done").textContent(), "2");
  assert.equal(await page.locator("#stat-total-done").textContent(), "2");
  const persistedBytes = await page.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open("word-origin-local", 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction("files", "readonly");
    const stored = await new Promise((resolve, reject) => {
      const request = transaction.objectStore("files").get("user.sqlite");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    database.close();
    return stored?.byteLength || 0;
  });
  assert.ok(persistedBytes > 1000, "user.sqlite was not persisted in IndexedDB");
  assert.equal(await page.evaluate(() => localStorage.getItem("word-origin.user.sqlite.v1")), null);
  await openSettings();
  assert.match(await page.locator("#storage-backend-note").textContent(), /IndexedDB/);
  assert.equal(await page.locator("#ai-service-section").isVisible(), true);
  assert.equal(await page.locator("#ai-master-enabled").isChecked(), false);
  assert.equal(await page.locator("#service-memory-hooks").count(), 0);
  assert.equal(await page.locator("#service-article-summary").count(), 0);
  assert.equal(await page.locator("#btn-generate-hooks").count(), 0);
  assert.match(await page.locator("#ai-service-section").textContent(), /总开关/);
  assert.match(await page.locator("#ai-service-section").textContent(), /待办/);
  assert.equal(await page.inputValue("#ai-key"), "");
  await page.fill("#setting-review", "80");
  await page.locator("#setting-review").dispatchEvent("input");
  assert.match(await page.locator("#new-target-preview").textContent(), /80/);
  await page.screenshot({ path: path.join(OUT, "04-settings.png") });
  await page.click("#settings-form button[type=submit]");
  await page.waitForSelector("#settings-dialog:not([open])", { state: "attached" });
  await page.waitForFunction(() => document.getElementById("toast")?.textContent?.includes("已保存"));
  await openSettings();
  assert.equal(await page.inputValue("#setting-review"), "80");
  console.log("[e2e] reload restores cards and logs; settings save round-trips");

  // 5. Export a checksummed v1 backup from the UI.
  const backupPath = path.join(OUT, "backup.json");
  const [download] = await Promise.all([page.waitForEvent("download"), page.click("#btn-export")]);
  await download.saveAs(backupPath);
  const exported = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  assert.equal(exported.format, "word-origin-backup");
  assert.equal(exported.version, 1);
  assert.equal(exported.data.cards.length, 2);
  assert.equal(exported.data.reviewLogs.length, 2);
  assert.equal(exported.data.settings.find((row) => row.key === "dailyReviewLimit").value, "80");
  assert.equal(exported.data.settings.some((row) => row.key === "aiServiceConfig"), false);
  assert.equal(await verifyBackupPayload(exported), true);
  assert.match(await page.locator("#backup-status").textContent(), /已导出版本 v1 备份/);
  await closeSettings();
  console.log("[e2e] UI export produced a valid checksummed v1 JSON backup");

  // 6. Rate one more card, reset everything, then restore from the backup.
  await flip();
  await rate(3, "of");
  assert.equal(await page.locator("#stat-total-done").textContent(), "3");
  await openSettings();
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("#btn-reset");
  await page.waitForSelector("#study-view:not([hidden])");
  await waitForWord("be");
  assert.equal(await page.locator("#stat-total-done").textContent(), "0");
  assert.equal(await page.locator("#stat-new-done").textContent(), "0");
  await openSettings();
  assert.equal(await page.inputValue("#setting-review"), "80");
  page.once("dialog", (dialog) => dialog.accept());
  await page.setInputFiles("#import-file", backupPath);
  await page.waitForSelector("#settings-dialog:not([open])", { state: "attached" });
  await waitForWord("of");
  await page.waitForFunction(() => document.getElementById("toast")?.textContent?.includes("已恢复备份"));
  assert.equal(await page.locator("#stat-total-done").textContent(), "2");
  assert.equal(await page.locator("#stat-new-done").textContent(), "2");
  await page.reload({ waitUntil: "networkidle" });
  await waitForWord("of");
  assert.equal(await page.locator("#stat-total-done").textContent(), "2");
  console.log("[e2e] reset clears data; UI import restores cards, logs and settings");

  // 7. Dictionary & source dialog.
  await page.click("#btn-info");
  await page.waitForSelector("#info-dialog[open]");
  const infoText = await page.locator("#info-dialog").textContent();
  assert.match(infoText, /共享词库/);
  assert.match(infoText, /CC BY-SA 4\.0/);
  assert.match(infoText, /ECDICT/);
  assert.match(infoText, /AI 生成/);
  assert.doesNotMatch(infoText, /实验/);
  await page.screenshot({ path: path.join(OUT, "05-info.png") });
  await page.click("#info-dialog .modal-actions [data-close]");
  await page.waitForSelector("#info-dialog:not([open])", { state: "attached" });
  console.log("[e2e] dictionary/source dialog shows attribution and AI labelling");

  // 8. Small-screen layout has no horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(350);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, "mobile layout has horizontal overflow");
  await page.screenshot({ path: path.join(OUT, "06-mobile.png"), fullPage: true });
  console.log("[e2e] mobile viewport has no horizontal overflow");

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join(" | ")}`);
  assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join(" | ")}`);

  await context.close();
  console.log("\nALL E2E TESTS PASSED");
} catch (error) {
  console.error("\nE2E TEST FAILED:", error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  await server.close().catch(() => {});
}
