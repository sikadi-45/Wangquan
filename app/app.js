import { SqlJsStorage } from "./storage.js";
import { BackupError } from "./backup.js";
import { openUserPersistence } from "./persist.js";
import {
  CloudSyncError,
  clearSyncConfig,
  createSyncSpace,
  getCloudApiBase,
  loadSyncConfig,
  normalizeSyncCode,
  pullSyncEvents,
  pushSyncEvents,
  saveSyncConfig,
  verifySyncCode,
} from "./cloud-sync.js";
import { generateMemoryHook, generateOriginExplanation } from "./ai-core.js";
import {
  AI_SERVICE_CONFIG_KEY,
  DECKS,
  DEFAULT_AI_CONFIG,
  DEFAULT_DECK,
  DEFAULT_ONBOARDING,
  DEFAULT_SETTINGS,
  DEFAULT_SIDEBAR_CARDS,
  MAX_BREAK_INTERVAL,
  MAX_NEW_PER_DAY,
  MAX_REVIEW_PER_DAY,
  MAX_TASKS_PER_DAY,
  PARAM_VERSION,
  ONBOARDING_KEY,
  SELECTED_DECK_KEY,
  SIDEBAR_CARDS_KEY,
  STUDY_PRESETS,
  calculateNewTarget,
  escapeHtml,
  formatDueDate,
  formatInterval,
  isValidAiBaseUrl,
  localDateString,
  normalizeAiConfig,
  normalizeDeckId,
  normalizeSidebarCards,
  normalizeSettings,
  onboardingSettings,
  posLabel,
  relationLabel,
  sourceLabel,
  stateLabel,
  shouldPauseForBreak,
} from "./domain.js";

const RING_CIRCUMFERENCE = 2 * Math.PI * 50;

const RATING_LABELS = { 1: "忘记", 2: "费力", 3: "记得", 4: "秒答" };
const PART_KIND_LABELS = { prefix: "前缀", root: "词根 / 词基", suffix: "后缀", base: "词基" };
const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
const ETYMOLOGY_REVEAL_HINT =
  "翻面核对后，这里会显示当前词的构词拆解、词源链与 AI 词源解释。";
const ETYMOLOGY_EMPTY_HINT = "当前没有正在学习的词卡。下一张词会在这里显示词源与构词。";
const AI_SERVICE_INTRO_DESKTOP =
  "这里只管理接口配置和 AI 调用的总开关。具体服务在右侧“探索词源与构词”卡片内按词触发，不会自动请求或批量请求。";
const AI_SERVICE_INTRO_DIRECT =
  "在线网页版由浏览器直接请求你配置的 API 服务，API Key 只保存在当前浏览器，不经过忘荃服务器。请使用允许浏览器跨域（CORS）的接口；默认 DeepSeek 地址支持直连。";

const state = {
  storage: null,
  scheduler: null,
  dictInfo: null,
  settings: { ...DEFAULT_SETTINGS },
  plan: null,
  counts: null,
  logs: [],
  targetInfo: null,
  current: null,
  revealed: false,
  submitting: false,
  shownAt: 0,
  currentPreviews: new Map(),
  toastTimer: null,
  sidebarCards: { ...DEFAULT_SIDEBAR_CARDS },
  sidebarCustomizerOpen: false,
  persistenceBackend: null,
  deck: DEFAULT_DECK,
  aiConfig: normalizeAiConfig(DEFAULT_AI_CONFIG),
  aiKeyCleared: false,
  aiRequest: null,
  aiBridgeAvailable: true,
  syncConfig: null,
  syncing: false,
  syncBusy: false,
  syncAgain: false,
  syncTimer: null,
  syncLastError: "",
  syncNotice: "",
  settingsFormDirty: false,
};

const $ = (id) => document.getElementById(id);
const cardEl = $("card");

/* ------------------------------------------------------------
   Small utilities
   ------------------------------------------------------------ */

function prefersReducedMotion() {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
}

function showToast(message, isError = false) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.toggle("is-error", Boolean(isError));
  toast.classList.add("is-visible");
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => toast.classList.remove("is-visible"), 3600);
}

function formatToday(nowMs) {
  const date = new Date(nowMs);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 · ${WEEKDAYS[date.getDay()]}`;
}

function dueLabel(ms) {
  return `${formatInterval(ms)}${ms < 86400000 ? "后" : ""}`;
}

function ratingWord(rating) {
  return RATING_LABELS[rating] || "评分";
}

function renderChineseDefinition(text) {
  const lines = String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "<p>暂无中文释义</p>";
  return lines
    .map((line) => {
      const match = line.match(/^([a-z]+\.)\s*(.*)$/i);
      if (match) return `<p><span class="cn-pos">${escapeHtml(match[1])}</span>${escapeHtml(match[2])}</p>`;
      return `<p>${escapeHtml(line)}</p>`;
    })
    .join("");
}

function renderEnglishDefinition(text) {
  const lines = String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "<p>暂无英文释义</p>";
  return lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

/* ------------------------------------------------------------
   Static metadata + settings form
   ------------------------------------------------------------ */

function renderStaticInfo() {
  const info = state.dictInfo || {};
  const decks = deckOptions();
  const fmt = (value) => Number(value || 0).toLocaleString("zh-CN");
  const deckLabels = decks.filter((deck) => deck.id !== "all").map((deck) => deck.label).join(" / ");
  $("header-badge-text").textContent =
    `${fmt(info.lexemeCount)} 词 · ${deckLabels}`;
  $("storage-backend-note").textContent =
    state.persistenceBackend === "indexeddb"
      ? "本地持久化：IndexedDB 二进制存储（可承载大词库与长期复习记录）。"
      : "本地持久化：localStorage 回退模式（容量有限，请定期导出备份）。";

  const deckCountText = decks
    .map((deck) => `${deck.label} ${fmt(deck.count)} 词`)
    .join(" / ");
  const coreCount = Number(info.coreLexemeCount || info.lexemeCount || 0);
  const addedCount = Number(info.wordlistAddedLexemes || 0);
  const importedLists = decks.filter((deck) => deck.kind === "external-list");
  const importedText = importedLists.length
    ? importedLists
        .map(
          (deck) =>
            `${deck.label} 使用导入词表（${deck.sourceName || "已导入词表"}）：源文件 ${fmt(deck.rowCount)} 行，` +
            `${fmt(deck.lookupCount)} 个去重词头，收录 ${fmt(deck.count)} 词，排除 ${fmt(deck.excludedCount)} 条异常项` +
            (deck.unmatchedCount ? `，未匹配 ${fmt(deck.unmatchedCount)} 条` : "") +
            "。",
        )
        .join("")
    : "";
  const dictionaryText =
    `共享词库共 ${fmt(info.lexemeCount)} 词：原有核心词 ${fmt(coreCount)} 词，外部词表新增 ${fmt(addedCount)} 词。` +
    `可选择：${deckCountText}。选择范围后，待学新词、到期复习、计数和日志都只来自该词表的成员索引；` +
    "同一个词若同属多个范围只保存一份进度，切换范围不会复制词条或学习记录。" +
    "CET4、CET6、雅思、考研都按导入词表的完整词头范围检索。" +
    importedText;
  $("settings-dictionary").textContent = dictionaryText;
  $("info-deck-title").textContent = `${fmt(info.lexemeCount)} 词共享词库`;
  $("info-deck-copy").textContent =
    dictionaryText +
    "现代构词优先使用词典原文；词典没有的，仅在 AI 能给出可靠结构拆解时采用并标注“AI 生成”，其余核心词直接标注为“整体词”。";

  const ai = info.aiEnrichment || {};
  const covered = Number(ai.covered_lexemes || 0);
  const pending = Number(ai.pending_parts_lexemes || 0);
  const aiNote = covered > 0
    ? `现代构词信息已覆盖 ${fmt(covered)} 词：${fmt(ai.dict_parts_lexemes)} 词来自词典原文，` +
      `${fmt(ai.ai_parts_lexemes)} 词由 AI 给出结构拆解并标注“AI 生成”，` +
      `${fmt(ai.whole_word_lexemes)} 个核心词直接标注为“整体词”（本地固定标签，不是 AI 生成内容）。` +
      (pending > 0
        ? `另有 ${fmt(pending)} 个词表新增词尚未做现代构词检查，标为“待补充”，不冒充“整体词”。`
        : "") +
      "词源解释与记忆钩子不预置在词库中，打开 API 总开关后由用户自己的 API Key 在右侧词源卡片内按需生成，并按词缓存。"
    : "现代构词信息正在载入；只有 AI 真正给出的结构拆解会标注“AI 生成”，不进入历史词源链。";
  $("info-ai-note").textContent = aiNote;

  $("info-fsrs").textContent =
    `调度器固定为 ts-fsrs 6.0.1 的 FSRS-6 预设：目标记忆率 0.9、官方默认权重、不启用 fuzz。` +
    `卡片与复习日志保存完整状态快照，参数版本记录为 ${PARAM_VERSION}。`;

  const attribution = info.attribution || {};
  const container = $("attribution-list");
  container.replaceChildren();
  for (const item of Object.values(attribution)) {
    if (!item || typeof item !== "object") continue;
    const wrapper = document.createElement("div");
    wrapper.className = "attribution-item";
    const safe = (value) => escapeHtml(value ?? "");
    const license =
      item.license && item.license_url
        ? ` · <a href="${safe(item.license_url)}" target="_blank" rel="noreferrer">${safe(item.license)}</a>`
        : item.license
          ? ` · ${safe(item.license)}`
          : "";
    wrapper.innerHTML =
      `<strong>${safe(item.name)}</strong>` +
      `<p><a href="${safe(item.url)}" target="_blank" rel="noreferrer">${safe(item.url)}</a>${license}</p>` +
      `<p>${safe(item.note)}</p>`;
    container.appendChild(wrapper);
  }
}

function currentDeck() {
  const decks = deckOptions();
  return decks.find((deck) => deck.id === state.deck) || decks[0];
}

function deckOptions() {
  return state.dictInfo?.decks?.length
    ? state.dictInfo.decks
    : DECKS.map((deck) => ({ ...deck, count: 0 }));
}

function renderDeckPicker() {
  const container = $("deck-picker");
  const decks = deckOptions();
  container.replaceChildren(
    ...decks.map((deck) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `deck-option${deck.id === state.deck ? " is-active" : ""}`;
      button.dataset.deck = deck.id;
      button.setAttribute("aria-pressed", String(deck.id === state.deck));
      button.title = `${deck.title} · ${deck.count} 词${deck.sourceName ? ` · ${deck.sourceName}` : ""}`;
      button.innerHTML =
        `<span class="deck-option-copy"><span class="deck-option-label">${escapeHtml(deck.label)}</span>` +
        `<span class="deck-option-title">${escapeHtml(deck.title)}</span></span>` +
        `<span class="deck-option-count">${Number(deck.count).toLocaleString("zh-CN")} 词</span>`;
      return button;
    }),
  );
}

async function reloadDeck() {
  const stored = await state.storage.getPreference(SELECTED_DECK_KEY, DEFAULT_DECK);
  state.deck = normalizeDeckId(stored, deckOptions());
  renderDeckPicker();
}

async function selectDeck(deckId) {
  const next = normalizeDeckId(deckId, deckOptions());
  if (next === state.deck) return;
  if (state.current && state.revealed) {
    showToast("请先完成当前卡片，再切换背诵词库。");
    return;
  }
  const previous = state.deck;
  state.deck = next;
  try {
    await state.storage.setPreference(SELECTED_DECK_KEY, next);
    renderDeckPicker();
    await refreshUI({ advance: true, scrollToCard: false });
    showToast(`已切换到「${currentDeck().label}」`);
    scheduleCloudSync();
  } catch (error) {
    console.error(error);
    state.deck = previous;
    renderDeckPicker();
    try {
      await state.storage.setPreference(SELECTED_DECK_KEY, previous);
    } catch {
      // The visible UI has already been restored to the previous deck.
    }
    showToast(`切换词库失败：${error.message || error}`, true);
  }
}

function readSettingsForm() {
  return normalizeSettings({
    dailyNewWords: $("setting-new").value,
    dailyReviewLimit: $("setting-review").value,
    dailyTaskLimit: $("setting-task-limit").value,
    breakEvery: $("setting-break-every").value,
    examDate: $("setting-exam").value,
  });
}

function fillSettingsForm() {
  $("setting-new").value = state.settings.dailyNewWords;
  $("setting-review").value = state.settings.dailyReviewLimit;
  $("setting-task-limit").value = state.settings.dailyTaskLimit;
  $("setting-break-every").value = state.settings.breakEvery;
  $("setting-exam").value = state.settings.examDate || "";
  state.settingsFormDirty = false;
  updateSettingsPreview();
}

function updateSettingsPreview() {
  const candidate = normalizeSettings({
    dailyNewWords: $("setting-new").value,
    dailyReviewLimit: $("setting-review").value,
    dailyTaskLimit: $("setting-task-limit").value,
    breakEvery: $("setting-break-every").value,
    examDate: $("setting-exam").value,
  });
  const now = Date.now();
  const counts = state.counts || { remainingNew: state.dictInfo?.lexemeCount || 0, introducedToday: 0 };
  const remainingAtStart = counts.remainingNew + counts.introducedToday;
  const targetInfo = calculateNewTarget({
    examDate: candidate.examDate,
    nowMs: now,
    remainingNew: remainingAtStart,
    configuredNew: candidate.dailyNewWords,
  });
  const breakText =
    candidate.breakEvery > 0
      ? `每完成 ${candidate.breakEvery} 张暂停休息一次（仅当队列还有剩余）。`
      : "未启用自动休息暂停。";
  const reviewText =
    `每日复习上限 ${candidate.dailyReviewLimit} 张、每日总任务上限 ${candidate.dailyTaskLimit} 张；` +
    `到期复习优先，超出部分自动顺延。${breakText}`;
  if (targetInfo.mode === "exam") {
    $("new-target-preview").textContent =
      `按考试日期倒推：还剩 ${targetInfo.daysLeft} 天、今天开始时未学 ${remainingAtStart} 词，` +
      `今日新词配额为 ${targetInfo.target} 个（单日上限 ${MAX_NEW_PER_DAY}）。${reviewText}`;
  } else {
    $("new-target-preview").textContent =
      `未设置未来考试日期：今日新词使用固定配额 ${candidate.dailyNewWords} 个（上限 ${MAX_NEW_PER_DAY}）。${reviewText}`;
  }
  $("setting-new").setAttribute("aria-invalid", String(!(Number($("setting-new").value) >= 1 && Number($("setting-new").value) <= MAX_NEW_PER_DAY)));
  $("setting-review").setAttribute(
    "aria-invalid",
    String(!(Number($("setting-review").value) >= 1 && Number($("setting-review").value) <= MAX_REVIEW_PER_DAY)),
  );
  $("setting-task-limit").setAttribute(
    "aria-invalid",
    String(!(Number($("setting-task-limit").value) >= 1 && Number($("setting-task-limit").value) <= MAX_TASKS_PER_DAY)),
  );
  $("setting-break-every").setAttribute(
    "aria-invalid",
    String(
      !(
        Number($("setting-break-every").value) >= 0 &&
        Number($("setting-break-every").value) <= MAX_BREAK_INTERVAL
      ),
    ),
  );
  const activePreset = Object.entries(STUDY_PRESETS).find(
    ([, preset]) =>
      preset.dailyNewWords === candidate.dailyNewWords &&
      preset.dailyReviewLimit === candidate.dailyReviewLimit &&
      preset.dailyTaskLimit === candidate.dailyTaskLimit,
  )?.[0];
  document.querySelectorAll("[data-preset]").forEach((button) => {
    button.classList.toggle("is-active", button.dataset.preset === activePreset);
  });
}

function fillAiForm() {
  $("ai-base-url").value = state.aiConfig.baseUrl;
  $("ai-model").value = state.aiConfig.model;
  $("ai-key").value = "";
  $("ai-master-enabled").checked = state.aiConfig.enabled === true;
  state.aiKeyCleared = false;
  $("ai-base-url").setAttribute("aria-invalid", "false");
  updateAiKeyStatus();
}

function readAiConfigForm() {
  const typedKey = $("ai-key").value.trim();
  const apiKey = typedKey || (state.aiKeyCleared ? "" : state.aiConfig.apiKey);
  return normalizeAiConfig({
    apiKey,
    baseUrl: $("ai-base-url").value,
    model: $("ai-model").value,
    enabled: $("ai-master-enabled").checked,
  });
}

function hasCloudSync() {
  return Boolean(state.syncConfig?.code);
}

function hasAiTransport() {
  return typeof globalThis.fetch === "function";
}

function updateAiKeyStatus() {
  const typedKey = $("ai-key").value.trim();
  let text;
  if (typedKey) text = "点击“保存设置”后更新 API Key；输入内容不会显示在页面其他位置。";
  else if (state.aiKeyCleared) text = "点击“保存设置”后将清除已保存的 API Key。";
  else if (state.aiConfig.apiKey) text = "已保存 API Key（仅存于当前浏览器，不进入备份）。";
  else text = "尚未保存 API Key。";
  $("ai-key-status").textContent = text;
  $("btn-clear-ai-key").disabled =
    !hasAiTransport() || (!typedKey && !state.aiKeyCleared && !state.aiConfig.apiKey);
}

function aiReadinessMessage() {
  if (!hasAiTransport()) {
    return "当前浏览器环境不支持网络请求，无法调用 AI 服务。";
  }
  if (!state.aiConfig.enabled) {
    return "请先在“数据与设置 → API 服务”中打开“允许调用 AI 服务”总开关。";
  }
  if (!state.aiConfig.apiKey) {
    return "请先在“数据与设置 → API 服务”中填写并保存 API Key。";
  }
  if (!isValidAiBaseUrl(state.aiConfig.baseUrl)) {
    return "API 地址格式不正确，请先在“数据与设置 → API 服务”中修正并保存。";
  }
  if (!state.aiBridgeAvailable) {
    try {
      if (new URL(state.aiConfig.baseUrl).protocol !== "https:") {
        return "在线网页版只能直连 HTTPS 的 API 地址，请修改 API 地址后重试。";
      }
    } catch {
      return "API 地址格式不正确，请先在“数据与设置 → API 服务”中修正并保存。";
    }
  }
  return "";
}

function applyRuntimeCapabilities() {
  const bridgeAvailable = state.aiBridgeAvailable;
  const aiAvailable = hasAiTransport();
  const aiSection = $("ai-service-section");
  $("ai-runtime-note").hidden = aiAvailable;
  $("info-ai-runtime-note").hidden = aiAvailable;
  $("ai-service-intro").textContent = bridgeAvailable
    ? AI_SERVICE_INTRO_DESKTOP
    : AI_SERVICE_INTRO_DIRECT;
  aiSection.classList.toggle("is-unavailable", !aiAvailable);
  aiSection.querySelectorAll("input, button").forEach((control) => {
    control.disabled = !aiAvailable;
  });
  if (aiAvailable) updateAiKeyStatus();

  const installed =
    window.matchMedia?.("(display-mode: standalone)")?.matches === true || navigator.standalone === true;
  const canInstall = !bridgeAvailable && window.isSecureContext && "serviceWorker" in navigator && !installed;
  $("pwa-install-section").hidden = !canInstall;
  renderSyncUI();
}

/* ------------------------------------------------------------
   Plan / stats rendering
   ------------------------------------------------------------ */

function computeTarget(counts, nowMs) {
  // Keep today's quota stable as new words are completed.  On a new local
  // day introducedToday resets to zero and the exam-date pace recalculates.
  return calculateNewTarget({
    examDate: state.settings.examDate,
    nowMs,
    remainingNew: counts.remainingNew + counts.introducedToday,
    configuredNew: state.settings.dailyNewWords,
  });
}

async function fetchPlanSnapshot() {
  const now = Date.now();
  const counts = await state.storage.getCounts(now, { deck: state.deck });
  const targetInfo = computeTarget(counts, now);
  const plan = await state.storage.getTodayQueue(now, {
    newTarget: targetInfo.target,
    reviewLimit: state.settings.dailyReviewLimit,
    taskLimit: state.settings.dailyTaskLimit,
    deck: state.deck,
  });
  const logs = await state.storage.getTodayLogs(now, { deck: state.deck });
  return { now, counts, targetInfo, plan, logs };
}

function updatePlanUI({ plan, counts, targetInfo, logs, now }) {
  state.plan = plan;
  state.counts = counts;
  state.targetInfo = targetInfo;
  state.logs = logs;

  $("today-date").textContent = formatToday(now);
  const deck = currentDeck();
  const fmt = (value) => Number(value || 0).toLocaleString("zh-CN");
  $("session-sub").textContent = `${deck.label} · 先主动回忆，再翻面核对。`;
  $("current-deck-note").textContent =
    `当前范围：${deck.label}（${deck.title}）· ${fmt(counts.lexemeTotal)} 词。` +
    "待学新词、到期复习与下方统计都只计算这个范围。";
  renderDeckPicker();

  const pct = plan.newTarget > 0
    ? Math.min(100, Math.max(0, Math.round((plan.introducedToday / plan.newTarget) * 100)))
    : plan.remainingNew === 0
      ? 100
      : 0;
  $("ring-percent").textContent = `${pct}%`;
  $("ring-fill").style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - pct / 100));
  $("ring-percent").parentElement.parentElement?.querySelector("svg")?.setAttribute(
    "aria-label",
    `今日新词进度 ${pct}%，已学 ${plan.introducedToday} / ${plan.newTarget}`,
  );

  $("stat-due").textContent = String(plan.dueTotal);
  $("stat-due-note").textContent =
    plan.duePostponed > 0
      ? `已顺延 ${plan.duePostponed} 张`
      : plan.dueTotal > 0
        ? "按逾期顺序优先"
        : "暂无到期";
  $("stat-new-done").textContent = String(plan.introducedToday);
  $("stat-new-target").textContent = String(plan.newTarget);
  $("stat-new-note").textContent =
    targetInfo.mode === "exam" ? `考试倒推 · 剩 ${targetInfo.daysLeft} 天` : "每日固定配额";
  $("stat-total-done").textContent = fmt(counts.introducedTotal);
  $("stat-total-target").textContent = fmt(counts.lexemeTotal);
  $("stat-total-label").textContent = `${deck.label} · 共 ${fmt(counts.lexemeTotal)} 词`;

  $("queue-position").textContent =
    plan.queue.length > 0 ? `还剩 ${plan.queue.length} 张` : "今日队列已清空";

  // Daily summary
  let summaryTitle;
  let summaryText;
  if (plan.queue.length > 0) {
    if (plan.dueQueued > 0) {
      summaryTitle = "先复习，再学新词";
    } else {
      summaryTitle = "先打好新词的地基";
    }
    summaryText =
      `今日已完成 ${plan.completedToday}/${plan.taskLimit} 张，队列还剩 ${plan.queue.length} 张：` +
      `${plan.dueQueued} 复习 + ${plan.newQueued} 新词。`;
  } else if (plan.taskLimitReached) {
    summaryTitle = "今日任务量已完成";
    summaryText = `已完成每日任务上限 ${plan.taskLimit} 张。` +
      (plan.duePostponed > 0 ? `${plan.duePostponed} 张到期复习顺延，不会丢失。` : "可以安心休息，明天继续。");
  } else if (plan.duePostponed > 0) {
    summaryTitle = "到达今日复习上限";
    summaryText = `还有 ${plan.duePostponed} 张到期卡片顺延，不会丢失；可明天继续，或在设置中提高上限。`;
  } else if (plan.nextDueAt) {
    summaryTitle = "这一轮先到这里";
    summaryText = `下一次复习${dueLabel(plan.nextDueAt - now)}到期，调整一下再回来。`;
  } else if (plan.remainingNew === 0) {
    summaryTitle = `${deck.label} 的 ${Number(counts.lexemeTotal).toLocaleString("zh-CN")} 词已全部学完`;
    summaryText = "接下来只需要按 FSRS 安排复习，保持节奏即可。";
  } else {
    summaryTitle = "今日任务已完成";
    summaryText = "今天的新词与当前到期复习已清空，下一次复习会按计划出现。";
  }
  $("plan-summary-title").textContent = summaryTitle;
  $("plan-summary-text").textContent = summaryText;

  // Next review side card
  if (plan.nextDueAt) {
    $("next-due-title").textContent = formatDueDate(plan.nextDueAt, now);
    $("next-due-text").textContent =
      `距离下一张到期还有 ${formatInterval(plan.nextDueAt - now)}。` +
      (plan.nextDueAt - now < 3600000 ? "到时间后点击“刷新今日队列”继续。" : "可以先休息，按时回来复习。");
  } else if (plan.duePostponed > 0) {
    $("next-due-title").textContent = plan.taskLimitReached ? "今日任务量已到上限" : "复习上限已到";
    $("next-due-text").textContent = plan.taskLimitReached
      ? `当前有 ${plan.duePostponed} 张到期卡片顺延。今天已完成 ${plan.taskLimit} 张任务，明天继续即可。`
      : `当前有 ${plan.duePostponed} 张到期卡片顺延。可以在设置里调整每日复习上限，或在明天继续。`;
  } else {
    $("next-due-title").textContent = "暂无待到期";
    $("next-due-text").textContent =
      plan.remainingNew > 0
        ? "完成新词学习后，下一次复习会按 FSRS 的安排出现在这里。"
        : "全部新词都已学过，当前没有更多到期复习安排。";
  }

  if (state.current) updateCardCounter();
}

/* ------------------------------------------------------------
   Card rendering
   ------------------------------------------------------------ */

function updateCardCounter() {
  if (!state.current || !state.plan) return;
  const completed = state.plan.reviewsDoneToday + state.plan.introducedToday;
  const total = completed + state.plan.queue.length;
  $("card-counter").textContent =
    `${String(completed + 1).padStart(2, "0")} / ${String(Math.max(completed + 1, total)).padStart(2, "0")}`;
}

function renderParts(lexeme) {
  const parts = lexeme.parts || [];
  const note = String(lexeme.partsNote || "").trim();
  const hasParts = parts.length > 0;
  const partsStatus = String(lexeme.partsStatus || "");
  const pending = !hasParts && !note && partsStatus === "pending";
  const source = hasParts
    ? parts[0]?.source || lexeme.partsNoteSource || "ai"
    : note
      ? lexeme.partsNoteSource || "ai"
      : pending
        ? "pending"
        : "whole";
  const sourceBadge = $("parts-source");
  sourceBadge.hidden = false;
  sourceBadge.dataset.source = source;
  sourceBadge.textContent =
    source === "whole" ? "整体词" : source === "pending" ? "待补充" : sourceLabel(source);
  const displayNote = pending
    ? "这个词尚未经过现代构词检查，暂不提供结构拆解，也不会标成“整体词”。"
    : note;
  $("parts-note").hidden = !displayNote;
  $("parts-note").textContent = displayNote;
  $("parts-list").innerHTML = parts
    .map((part) => {
      const clickable = part.kind === "root" || part.kind === "base";
      const tag = clickable ? "button" : "div";
      const attr = clickable
        ? `type="button" data-root-part="${escapeHtml(part.part)}"`
        : "";
      const kindLabel = PART_KIND_LABELS[part.kind] || part.kind;
      const sourceText = `${sourceLabel(part.source)}${clickable ? " · 查看同根词" : ""}`;
      const classes = [
        "part-chip",
        `is-${part.kind}`,
        part.source === "ai" ? "is-ai" : "",
        clickable ? "is-clickable" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return (
        `<${tag} class="${classes}" ${attr}>` +
        `<span class="part-main"><span class="part-text">${escapeHtml(part.part)}</span>` +
        `<span class="part-kind">${escapeHtml(kindLabel)}</span></span>` +
        (part.meaning ? `<span class="part-meaning">${escapeHtml(part.meaning)}</span>` : "") +
        `<span class="part-source">${escapeHtml(sourceText)}</span>` +
        `</${tag}>`
      );
    })
    .join("");
}

function renderChain(lexeme) {
  const links = lexeme.etymology || [];
  $("chain-empty").hidden = links.length > 0;
  $("chain-list").hidden = links.length === 0;
  if (!links.length) {
    $("chain-list").innerHTML = "";
    return;
  }
  const current = `<li class="chain-current"><span class="chain-lang">英语</span><span class="chain-form">${escapeHtml(lexeme.word)}</span></li>`;
  const steps = links
    .map((link) => {
      const sourceSuffix = link.source && link.source !== "dict" ? ` · ${sourceLabel(link.source)}` : "";
      const form = link.form
        ? `<span class="chain-form">${escapeHtml(link.form)}</span>`
        : `<span class="chain-gloss">词形未载</span>`;
      const gloss = link.gloss ? `<span class="chain-gloss">${escapeHtml(link.gloss)}</span>` : "";
      return (
        `<li class="chain-step">` +
        `<span class="chain-relation">${escapeHtml(relationLabel(link.relType))}</span>` +
        `<div class="chain-node"><span class="chain-lang">${escapeHtml(link.lang)}${escapeHtml(sourceSuffix)}</span>` +
        `${form}${gloss}</div></li>`
      );
    })
    .join("");
  $("chain-list").innerHTML = current + steps;
}

function renderOriginExplanation(lexeme) {
  const explanation = String(lexeme.originExplanation || "").trim();
  const description = $("origin-explanation");
  description.hidden = !explanation;
  description.textContent = explanation;

  const request = state.aiRequest;
  const myRequest = request?.key === lexeme.key ? request : null;
  const button = $("btn-generate-origin-explanation");
  button.textContent = explanation ? "重新生成词源解释" : "生成词源解释";
  button.disabled = Boolean(request) || !hasAiTransport();

  const readiness = aiReadinessMessage();
  let status;
  if (myRequest?.type === "origin") {
    status = "正在根据词源链调用 API 生成…";
  } else if (request) {
    status = myRequest
      ? "当前词的另一项 AI 生成正在进行，请稍候。"
      : "另一个 AI 请求正在进行，请稍候。";
  } else if (readiness) {
    status = readiness;
  } else if (!(lexeme.etymology || []).length) {
    status = "这个单词没有可用的结构化词源链，无法生成词源解释。";
  } else if (explanation) {
    status = "已保存到当前浏览器；如需更新可重新生成。";
  } else {
    status = "点击按钮后才会调用 API；会发送当前单词和上方词源链，可能产生费用。";
  }
  $("origin-explanation-status").textContent = status;
}

function renderMemoryHook(lexeme) {
  const hook = String(lexeme.memoryHook || "").trim();
  $("memory-hook").hidden = !hook;
  $("memory-hook").textContent = hook;
  $("hook-empty").hidden = Boolean(hook);

  const badge = $("hook-source");
  badge.dataset.source = lexeme.memoryHookSource || "ai";
  badge.textContent = sourceLabel(lexeme.memoryHookSource || "ai");

  const request = state.aiRequest;
  const myRequest = request?.key === lexeme.key ? request : null;
  const button = $("btn-generate-hook");
  button.hidden = false;
  button.textContent = hook ? "重新生成记忆钩子" : "生成记忆钩子";
  button.disabled = Boolean(request) || !hasAiTransport();

  const readiness = aiReadinessMessage();
  let status;
  if (myRequest?.type === "memory-hook") {
    status = "正在调用 API 生成…";
  } else if (request) {
    status = myRequest
      ? "当前词的另一项 AI 生成正在进行，请稍候。"
      : "另一个 AI 请求正在进行，请稍候。";
  } else if (readiness) {
    status = readiness;
  } else if (hook) {
    status = "已保存到当前浏览器；如需更换可重新生成。";
  } else {
    status = "点击按钮后才会调用 API，可能产生费用。";
  }
  $("hook-status").textContent = status;
}

function showEtymologyPlaceholder(message) {
  $("etymology-placeholder").textContent = message;
  $("etymology-placeholder").hidden = false;
  $("etymology-content").hidden = true;
}

function clearEtymologyCard() {
  $("etymology-word").textContent = "—";
  const network = $("root-network");
  network.hidden = true;
  network.innerHTML = "";
  showEtymologyPlaceholder(ETYMOLOGY_EMPTY_HINT);
}

function renderEtymology(lexeme) {
  $("etymology-word").textContent = lexeme.word || "—";
  const network = $("root-network");
  network.hidden = true;
  network.innerHTML = "";

  renderParts(lexeme);
  renderChain(lexeme);

  const noteBlock = $("note-block");
  noteBlock.hidden = !lexeme.etymologyNote;
  if (lexeme.etymologyNote) {
    $("etym-note").textContent = lexeme.etymologyNote;
    const badge = noteBlock.querySelector(".source-badge");
    if (badge) {
      badge.dataset.source = lexeme.etymologyNoteSource || "dict";
      badge.textContent = sourceLabel(lexeme.etymologyNoteSource || "dict");
    }
  }

  renderOriginExplanation(lexeme);
  renderMemoryHook(lexeme);

  // The etymology card always lives in the right column, but its contents stay
  // gated until the current card is flipped so they cannot spoil recall.
  const visible = Boolean(state.current && state.revealed && state.current.key === lexeme.key);
  $("etymology-content").hidden = !visible;
  $("etymology-placeholder").hidden = visible;
  $("etymology-placeholder").textContent = ETYMOLOGY_REVEAL_HINT;
}

/* ------------------------------------------------------------
   Right-column cards and deck selector: user-controlled visibility
   ------------------------------------------------------------ */

function applySidebarCardVisibility() {
  const { dailyPlan, etymology, nextReview, howItWorks, deckSelector } = state.sidebarCards;
  $("deck-panel").hidden = !deckSelector;
  $("daily-plan-card").hidden = !dailyPlan;
  $("etymology-card").hidden = !etymology;
  $("next-review-card").hidden = !nextReview;
  $("how-it-works-card").hidden = !howItWorks;
  $("sidebar-customize-panel").hidden = !state.sidebarCustomizerOpen;
  $("btn-sidebar-customize").setAttribute("aria-expanded", String(state.sidebarCustomizerOpen));
  document.querySelectorAll("input[data-sidebar-card]").forEach((input) => {
    input.checked = Boolean(state.sidebarCards[input.dataset.sidebarCard]);
  });
  $("sidebar-empty-note").hidden = dailyPlan || etymology || nextReview || howItWorks;
}

async function reloadSidebarCards() {
  const stored = await state.storage.getPreference(SIDEBAR_CARDS_KEY, DEFAULT_SIDEBAR_CARDS);
  state.sidebarCards = normalizeSidebarCards(stored);
  applySidebarCardVisibility();
}

async function setSidebarCardVisible(key, visible) {
  const previous = { ...state.sidebarCards };
  const next = normalizeSidebarCards({ ...state.sidebarCards, [key]: Boolean(visible) });
  state.sidebarCards = next;
  applySidebarCardVisibility();
  try {
    await state.storage.setPreference(SIDEBAR_CARDS_KEY, next);
    scheduleCloudSync();
  } catch (error) {
    console.error(error);
    state.sidebarCards = previous;
    applySidebarCardVisibility();
    showToast(`卡片显示偏好保存失败：${error.message || error}`, true);
  }
}

function toggleSidebarCustomizer(forceOpen) {
  state.sidebarCustomizerOpen = typeof forceOpen === "boolean" ? forceOpen : !state.sidebarCustomizerOpen;
  applySidebarCardVisibility();
}

function setKindPill(type, fsrsCard) {
  const node = $("card-kind");
  node.classList.remove("is-review", "is-learning");
  if (type === "new") {
    node.textContent = "新词";
    return;
  }
  const fsrsState = Number(fsrsCard?.state ?? 2);
  node.textContent = stateLabel(fsrsState) === "新词" ? "到期复习" : stateLabel(fsrsState);
  if (fsrsState === 2) node.classList.add("is-review");
  else node.classList.add("is-learning");
}

function setRatingsDisabled(disabled) {
  document.querySelectorAll(".rate-btn").forEach((button) => {
    button.disabled = disabled;
  });
}

function resetRatingIntervals() {
  document.querySelectorAll(".rate-interval").forEach((node) => {
    node.textContent = "—";
  });
}

function loadCard(item, snapshot, { scrollToCard = false } = {}) {
  const { lexeme } = item;
  state.current = { type: item.type, key: item.key, lexeme, card: item.card || null };
  state.revealed = false;
  state.submitting = false;
  state.currentPreviews = new Map();
  state.shownAt = performance.now();

  cardEl.classList.remove("is-revealed");
  cardEl.dataset.key = lexeme.key;
  cardEl.dataset.deck = state.deck;
  cardEl.dataset.queueType = item.type;
  $("answer").hidden = true;
  $("front-prompt").hidden = false;
  $("rating-area").hidden = true;
  $("btn-reveal").disabled = false;
  $("card-kicker").textContent = "先回忆，再翻面";
  setRatingsDisabled(false);
  resetRatingIntervals();

  $("word").textContent = lexeme.word;
  $("phonetic").textContent = lexeme.phonetic || "";
  $("phonetic").hidden = !lexeme.phonetic;
  $("card-pos").textContent = posLabel(lexeme.pos);
  $("card-pos").hidden = !lexeme.pos;
  setKindPill(item.type, item.card);

  $("meaning-cn").innerHTML = renderChineseDefinition(lexeme.definitionCn);
  $("meaning-cn-source").textContent =
    lexeme.definitionCnSource === "wordlist" ? "词表原文 · KyleBing" : "ECDICT";
  $("meaning-en").innerHTML = renderEnglishDefinition(lexeme.definitionEn);
  const examples = Array.isArray(lexeme.examples) ? lexeme.examples : [];
  $("examples-block").hidden = examples.length === 0;
  $("examples-list").replaceChildren(
    ...examples.map((example) => {
      const li = document.createElement("li");
      li.textContent = example;
      return li;
    }),
  );
  renderEtymology(lexeme);

  if (snapshot?.plan) {
    $("queue-position").textContent = `还剩 ${snapshot.plan.queue.length} 张`;
  }
  updateCardCounter();
  cardEl.focus({ preventScroll: true });
  // Subsequent cards start with the card top just below the sticky header.
  // An initial page load instead stays at the top to show the heading and the
  // sidebar customizer.
  if (scrollToCard) {
    requestAnimationFrame(() => {
      cardEl.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
    });
  }
}

async function revealAnswer() {
  if (!state.current || state.revealed) return;
  state.revealed = true;
  cardEl.classList.add("is-revealed");
  $("front-prompt").hidden = true;
  $("answer").hidden = false;
  $("rating-area").hidden = false;
  $("card-kicker").textContent = "核对后，按真实感受评分";
  renderEtymology(state.current.lexeme);

  const now = Date.now();
  let beforeCard;
  if (state.current.type === "review" && state.current.card) {
    beforeCard = state.current.card;
  } else {
    beforeCard = await state.scheduler.newCard({ now: new Date(now) });
  }
  try {
    const previews = state.storage.previewRatings(beforeCard, now);
    state.currentPreviews = new Map(previews.map((preview) => [preview.grade, preview]));
    for (const preview of previews) {
      const node = document.querySelector(`.rate-interval[data-interval="${preview.grade}"]`);
      if (node) node.textContent = dueLabel(preview.dueAt - now);
    }
  } catch (error) {
    console.warn("Could not preview FSRS intervals", error);
    showToast("评分间隔预览失败，但仍可正常评分。", true);
  }
  cardEl.focus({ preventScroll: true });
  requestAnimationFrame(() => {
    const rating = $("rating-area");
    const rect = rating.getBoundingClientRect();
    if (rect.bottom > window.innerHeight + 12) {
      rating.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" });
    }
  });
}

async function submitRating(rating) {
  if (!state.current || !state.revealed || state.submitting) return;
  if (![1, 2, 3, 4].includes(rating)) return;
  const snapshot = state.current;
  const preview = state.currentPreviews.get(rating);
  state.submitting = true;
  setRatingsDisabled(true);
  const now = Date.now();
  const elapsedMs = Math.max(0, Math.round(performance.now() - state.shownAt));
  try {
    await state.storage.saveReview({
      lexemeKey: snapshot.lexeme.key,
      rating,
      now,
      elapsedMs,
      queueType: snapshot.type,
    });
    scheduleCloudSync();
  } catch (error) {
    console.error(error);
    state.submitting = false;
    setRatingsDisabled(false);
    showToast(`评分保存失败：${error.message || error}`, true);
    return;
  }
  state.submitting = false;
  const intervalText = preview ? dueLabel(preview.dueAt - now) : "";
  showToast(intervalText ? `已记录「${ratingWord(rating)}」· 下次约 ${intervalText}` : `已记录「${ratingWord(rating)}」`);
  state.current = null;
  state.revealed = false;
  state.currentPreviews = new Map();
  try {
    await refreshUI({ advance: true, scrollToCard: true, allowBreak: true });
  } catch (error) {
    console.error(error);
    showToast(`评分已保存，但刷新队列失败：${error.message || error}`, true);
  }
}

/* ------------------------------------------------------------
   User-configured AI memory hooks
   ------------------------------------------------------------ */

async function requestAiJson(endpoint, body) {
  if (!state.aiBridgeAvailable) {
    const error = new Error("当前没有本机 AI 转发服务。");
    error.status = 400;
    error.code = "AI_BRIDGE_UNAVAILABLE";
    throw error;
  }
  const target = endpoint;
  let lastError;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const headers = { "Content-Type": "application/json" };
      const response = await fetch(target, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      let payload = {};
      try {
        payload = await response.json();
      } catch {
        // The status check below reports a clearer error for non-JSON replies.
      }
      if (!response.ok) {
        const error = new Error(payload?.error?.message || `AI 服务请求失败（HTTP ${response.status}）。`);
        error.status = response.status;
        error.code = payload?.error?.code || null;
        throw error;
      }
      return payload;
    } catch (error) {
      lastError = error.status
        ? error
        : Object.assign(
            new Error(
              "无法连接本机 AI 服务，请确认应用服务仍在运行。",
            ),
            {
              status: 0,
              cause: error,
            },
          );
      const retryable = lastError.status === 0 || lastError.status === 429 || lastError.status >= 500;
      if (!retryable || attempt === 2) throw lastError;
      await new Promise((resolve) => window.setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }
  throw lastError;
}

function annotateDirectAiError(error) {
  if (error?.code === "UPSTREAM_UNREACHABLE") {
    const wrapped = new Error(
      "无法从浏览器连接所配置的 API 服务。请检查网络和 API 地址，并确认该服务允许浏览器跨域（CORS）调用；默认 DeepSeek 接口支持直连。",
    );
    wrapped.status = 502;
    wrapped.code = "DIRECT_AI_UNREACHABLE";
    wrapped.cause = error;
    return wrapped;
  }
  return error;
}

function aiRequestConfig(config) {
  return {
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    enabled: config.enabled === true,
  };
}

async function requestMemoryHook(target, config = state.aiConfig) {
  if (!config.apiKey) throw new Error("请先在 API 服务中填写并保存你的 API Key。");
  const request = {
    word: target.word,
    pos: target.pos || "",
    definitionCn: target.definitionCn || "",
    phonetic: target.phonetic || "",
  };
  let payload;
  if (state.aiBridgeAvailable) {
    payload = await requestAiJson("/api/ai/memory-hook", {
      config: aiRequestConfig(config),
      ...request,
    });
  } else {
    try {
      payload = await generateMemoryHook({ config, ...request });
    } catch (error) {
      throw annotateDirectAiError(error);
    }
  }
  const hook = String(payload?.memory_hook || "").trim();
  if (!hook) {
    const error = new Error("API 没有返回可用的记忆钩子。");
    error.status = 502;
    error.code = "EMPTY_RESULT";
    throw error;
  }
  return hook;
}

async function requestOriginExplanation(lexeme, config = state.aiConfig) {
  if (!config.apiKey) throw new Error("请先在 API 服务中填写并保存你的 API Key。");
  const chain = (lexeme.etymology || []).map((link) => ({
    relType: link.relType,
    lang: link.lang,
    form: link.form,
    gloss: link.gloss,
  }));
  if (!chain.length) throw new Error("这个单词没有可用的结构化词源链。");
  const request = {
    word: lexeme.word,
    pos: lexeme.pos || "",
    definitionCn: lexeme.definitionCn || "",
    phonetic: lexeme.phonetic || "",
    chain,
  };
  let payload;
  if (state.aiBridgeAvailable) {
    payload = await requestAiJson("/api/ai/origin-explanation", {
      config: aiRequestConfig(config),
      ...request,
    });
  } else {
    try {
      payload = await generateOriginExplanation({ config, ...request });
    } catch (error) {
      throw annotateDirectAiError(error);
    }
  }
  const explanation = String(payload?.explanation || "").trim();
  if (!explanation) {
    const error = new Error("API 没有返回可用的词源解释。");
    error.status = 502;
    error.code = "EMPTY_RESULT";
    throw error;
  }
  return explanation;
}

async function generateCurrentHook() {
  if (!state.current || state.aiRequest) return;
  const readiness = aiReadinessMessage();
  if (readiness) {
    showToast(readiness, true);
    return;
  }
  const snapshot = state.current;
  const lexeme = snapshot.lexeme;
  state.aiRequest = { key: lexeme.key, type: "memory-hook" };
  renderEtymology(lexeme);
  try {
    const hook = await requestMemoryHook({
      word: lexeme.word,
      pos: lexeme.pos,
      definitionCn: lexeme.definitionCn,
      phonetic: lexeme.phonetic,
    });
    const saved = await state.storage.saveMemoryHook(lexeme.key, hook, { model: state.aiConfig.model });
    lexeme.memoryHook = saved.memoryHook;
    lexeme.memoryHookSource = "ai";
    if (state.current?.key === lexeme.key) {
      state.current.lexeme = lexeme;
    }
    showToast("记忆钩子已生成并保存");
    scheduleCloudSync();
  } catch (error) {
    console.error("AI memory hook request failed", error);
    showToast(`生成失败：${error.message || error}`, true);
  } finally {
    state.aiRequest = null;
    if (state.current) renderEtymology(state.current.lexeme);
  }
}

async function generateCurrentOriginExplanation() {
  if (!state.current || state.aiRequest) return;
  const readiness = aiReadinessMessage();
  if (readiness) {
    showToast(readiness, true);
    return;
  }
  const snapshot = state.current;
  const lexeme = snapshot.lexeme;
  if (!(lexeme.etymology || []).length) {
    showToast("这个单词没有可用的结构化词源链，无法生成词源解释。", true);
    return;
  }
  state.aiRequest = { key: lexeme.key, type: "origin-explanation" };
  renderEtymology(lexeme);
  try {
    const explanation = await requestOriginExplanation(lexeme);
    const saved = await state.storage.saveOriginExplanation(lexeme.key, explanation, {
      model: state.aiConfig.model,
    });
    lexeme.originExplanation = saved.originExplanation;
    lexeme.originExplanationSource = "ai";
    if (state.current?.key === lexeme.key) {
      state.current.lexeme = lexeme;
    }
    showToast("词源解释已生成并保存");
    scheduleCloudSync();
  } catch (error) {
    console.error("AI origin explanation request failed", error);
    showToast(`生成失败：${error.message || error}`, true);
  } finally {
    state.aiRequest = null;
    if (state.current) renderEtymology(state.current.lexeme);
  }
}

/* ------------------------------------------------------------
   Cloud sync + cloud AI transport
   ------------------------------------------------------------ */

function formatSyncTimestamp(ms) {
  const date = new Date(ms);
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, "0")}:${String(
    date.getMinutes(),
  ).padStart(2, "0")}`;
}

function syncErrorMessage(error) {
  if (error instanceof CloudSyncError && error.status === 401) {
    return "同步码无效或已失效，请断开本机后重新配对。";
  }
  return error?.message || String(error);
}

function renderSyncUI() {
  if (!state.storage) return;
  const connected = hasCloudSync();
  const hasApi = Boolean(getCloudApiBase());
  const busy = state.syncing || state.syncBusy;
  $("sync-unpaired").hidden = connected;
  $("sync-paired").hidden = !connected;
  $("sync-unavailable-note").hidden = hasApi;
  $("btn-sync-create").disabled = !hasApi || busy;
  $("sync-code-input").disabled = !hasApi || busy;
  $("btn-sync-join").disabled = !hasApi || busy;
  $("btn-sync-now").disabled = !hasApi || busy;
  $("btn-sync-disconnect").disabled = busy;
  $("btn-sync-copy").disabled = !connected || busy;
  if (connected) $("sync-code-display").textContent = state.syncConfig.code;

  const pending = state.storage.countPendingSyncEvents();
  let status;
  if (state.syncNotice) status = state.syncNotice;
  else if (state.syncing) status = "正在与云端同步…";
  else if (!connected) {
    status = hasApi
      ? "创建同步空间后，把同步码输入另一台设备即可配对。"
      : "云端服务地址尚未配置，暂时不能创建或加入同步空间。";
  } else if (!hasApi) {
    status = "云端服务地址尚未配置，无法同步。";
  } else if (navigator.onLine === false) {
    status = `当前离线，联网后会自动同步 · 待上传 ${pending} 条`;
  } else {
    const last = state.syncConfig.lastSyncedAt
      ? formatSyncTimestamp(state.syncConfig.lastSyncedAt)
      : "尚未完成首次同步";
    status = `同步码已保存在本机 · 上次同步：${last} · 待上传 ${pending} 条`;
  }
  $("sync-status").textContent = status;
  const errorText = state.syncLastError && !state.syncing ? state.syncLastError : "";
  $("sync-error").textContent = errorText;
  $("sync-error").hidden = !errorText;
}

async function refreshAfterCloudSync() {
  const settingsDialogOpen = Boolean($("settings-dialog")?.open);
  state.settings = await state.storage.getSettings();
  await reloadDeck();
  await reloadSidebarCards();
  if (!settingsDialogOpen || !state.settingsFormDirty) {
    fillSettingsForm();
    if (!settingsDialogOpen) fillAiForm();
  }
  applyRuntimeCapabilities();
  const snapshot = await refreshUI({ advance: false });
  // Background sync must not interrupt a valid current card. If another
  // device already reviewed it (or the remote deck changed), move on.
  if (state.current && snapshot.plan.queue[0]?.key !== state.current.key) {
    await refreshUI({ advance: true });
  }
  if (state.current) renderEtymology(state.current.lexeme);
  renderSyncUI();
}

function scheduleCloudSync(delay = 1400) {
  if (!hasCloudSync() || !getCloudApiBase()) return;
  if (state.syncTimer) window.clearTimeout(state.syncTimer);
  state.syncTimer = window.setTimeout(() => {
    state.syncTimer = null;
    void syncNow();
  }, delay);
}

async function syncNow({ manual = false } = {}) {
  if (!hasCloudSync() || !getCloudApiBase()) return false;
  if (state.syncing) {
    state.syncAgain = true;
    return false;
  }
  if (navigator.onLine === false) {
    if (manual) showToast("当前没有网络，联网后会自动同步。", true);
    renderSyncUI();
    return false;
  }

  state.syncing = true;
  state.syncNotice = "";
  state.syncLastError = "";
  renderSyncUI();
  let pushed = 0;
  const received = { reviewEventsAdded: 0, settingsUpdated: 0, aiCacheUpdated: 0 };
  try {
    const apiBase = getCloudApiBase();
    const code = state.syncConfig.code;
    for (let batch = 0; batch < 500; batch += 1) {
      const pending = state.storage.getPendingSyncEvents(200);
      if (!pending.length) break;
      await pushSyncEvents(apiBase, code, pending);
      await state.storage.acknowledgeSyncEvents(pending.map((event) => event.id));
      pushed += pending.length;
    }

    let cursor = Number.isInteger(state.syncConfig.lastCursor) ? state.syncConfig.lastCursor : 0;
    for (let pageIndex = 0; pageIndex < 200; pageIndex += 1) {
      const page = await pullSyncEvents(apiBase, code, cursor, 200);
      const events = Array.isArray(page.events) ? page.events : [];
      if (events.length) {
        const applied = await state.storage.applyRemoteSyncEvents(events);
        received.reviewEventsAdded += applied.reviewEventsAdded;
        received.settingsUpdated += applied.settingsUpdated;
        received.aiCacheUpdated += applied.aiCacheUpdated;
      }
      const nextCursor = Number.isInteger(page.cursor) && page.cursor >= cursor ? page.cursor : cursor;
      cursor = nextCursor;
      state.syncConfig = { ...state.syncConfig, lastCursor: cursor };
      saveSyncConfig(state.syncConfig);
      if (!page.hasMore || !events.length) break;
    }
    state.syncConfig = { ...state.syncConfig, lastCursor: cursor, lastSyncedAt: Date.now() };
    if (!saveSyncConfig(state.syncConfig)) {
      throw new Error("无法在本机保存同步状态，请检查浏览器存储空间。");
    }
    const remoteChanged =
      received.reviewEventsAdded > 0 || received.settingsUpdated > 0 || received.aiCacheUpdated > 0;
    if (remoteChanged) await refreshAfterCloudSync();
    if (manual) {
      const parts = [];
      if (pushed) parts.push(`上传 ${pushed} 条`);
      if (received.reviewEventsAdded) parts.push(`收到 ${received.reviewEventsAdded} 条复习`);
      if (received.settingsUpdated) parts.push(`更新 ${received.settingsUpdated} 项设置`);
      if (received.aiCacheUpdated) parts.push(`更新 ${received.aiCacheUpdated} 条 AI 缓存`);
      showToast(parts.length ? `同步完成：${parts.join("，")}` : "已是最新状态");
    }
    return true;
  } catch (error) {
    state.syncLastError = syncErrorMessage(error);
    if (manual) showToast(`同步失败：${state.syncLastError}`, true);
    console.warn("云同步失败", state.syncLastError);
    return false;
  } finally {
    state.syncing = false;
    renderSyncUI();
    applyRuntimeCapabilities();
    if (state.current) renderEtymology(state.current.lexeme);
    if (state.syncAgain) {
      state.syncAgain = false;
      scheduleCloudSync(300);
    }
  }
}

async function createCloudSpaceFlow() {
  if (state.syncBusy || state.syncing) return;
  const apiBase = getCloudApiBase();
  if (!apiBase) {
    showToast("云端服务地址尚未配置。", true);
    return;
  }
  state.syncBusy = true;
  state.syncLastError = "";
  state.syncNotice = "正在创建同步空间…";
  renderSyncUI();
  try {
    const space = await createSyncSpace(apiBase);
    const config = { code: space.code, lastCursor: 0, lastSyncedAt: 0 };
    if (!saveSyncConfig(config)) throw new Error("浏览器无法保存同步码，请检查存储权限。");
    state.syncConfig = config;
    state.storage.setSyncActive(true);
    await state.storage.prepareFullSync({ includeSettings: true });
    state.syncNotice = "";
    const ok = await syncNow({ manual: true });
    if (ok) showToast("同步空间已创建，把同步码输入另一台设备即可配对。");
    applyRuntimeCapabilities();
    if (state.current) renderEtymology(state.current.lexeme);
  } catch (error) {
    state.syncLastError = syncErrorMessage(error);
    showToast(`创建同步空间失败：${state.syncLastError}`, true);
  } finally {
    state.syncBusy = false;
    state.syncNotice = "";
    renderSyncUI();
  }
}

async function joinCloudSpaceFlow() {
  if (state.syncBusy || state.syncing) return;
  const apiBase = getCloudApiBase();
  if (!apiBase) {
    showToast("云端服务地址尚未配置。", true);
    return;
  }
  const code = normalizeSyncCode($("sync-code-input").value);
  if (!code) {
    showToast("同步码格式不正确，请核对后重新输入。", true);
    $("sync-code-input").focus();
    return;
  }
  state.syncBusy = true;
  state.syncLastError = "";
  state.syncNotice = "正在校验同步码…";
  renderSyncUI();
  try {
    await verifySyncCode(apiBase, code);
    const config = { code, lastCursor: 0, lastSyncedAt: 0 };
    if (!saveSyncConfig(config)) throw new Error("浏览器无法保存同步码，请检查存储权限。");
    state.syncConfig = config;
    state.storage.setSyncActive(true);
    await state.storage.markLocalSettingsOlderForJoin();
    await state.storage.prepareFullSync({ includeSettings: false });
    $("sync-code-input").value = "";
    state.syncNotice = "";
    const ok = await syncNow({ manual: true });
    if (ok) showToast("已加入同步空间。");
    applyRuntimeCapabilities();
    if (state.current) renderEtymology(state.current.lexeme);
  } catch (error) {
    state.syncLastError = syncErrorMessage(error);
    showToast(`加入同步空间失败：${state.syncLastError}`, true);
  } finally {
    state.syncBusy = false;
    state.syncNotice = "";
    renderSyncUI();
  }
}

async function disconnectCloudSync() {
  if (!hasCloudSync() || state.syncing || state.syncBusy) return;
  const confirmed = window.confirm(
    "断开本机的云同步？云端数据不会删除，重新输入原同步码可以恢复；本机尚未上传的同步队列会被清除。",
  );
  if (!confirmed) return;
  clearSyncConfig();
  state.syncConfig = null;
  state.syncLastError = "";
  state.syncNotice = "";
  try {
    await state.storage.clearSyncOutbox();
  } catch (error) {
    console.warn("清除同步队列失败", error);
  }
  state.storage.setSyncActive(false);
  applyRuntimeCapabilities();
  if (state.current) renderEtymology(state.current.lexeme);
  renderSyncUI();
  showToast("已断开本机云同步");
}

async function copySyncCode() {
  if (!hasCloudSync()) return;
  const code = state.syncConfig.code;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(code);
    } else {
      const area = document.createElement("textarea");
      area.value = code;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    showToast("同步码已复制");
  } catch {
    showToast("复制失败，请手动选择同步码。", true);
  }
}

async function detachCloudSyncForRestore() {
  if (!hasCloudSync()) return false;
  if (state.syncTimer) {
    window.clearTimeout(state.syncTimer);
    state.syncTimer = null;
  }
  state.syncAgain = false;
  clearSyncConfig();
  state.syncConfig = null;
  state.syncLastError = "";
  state.syncNotice = "";
  state.storage.setSyncActive(false);
  try {
    await state.storage.clearSyncOutbox();
  } catch (error) {
    console.warn("清除同步队列失败", error);
  }
  return true;
}

/* ------------------------------------------------------------
   Root network
   ------------------------------------------------------------ */

function renderRootNetwork(part, siblings) {
  const network = $("root-network");
  network.hidden = false;
  const head =
    `<div class="root-network-head"><span>同根词 · ${escapeHtml(part)}</span>` +
    `<button type="button" class="root-close" data-action="close-root" aria-label="关闭同根词">×</button></div>`;
  if (!siblings.length) {
    network.innerHTML =
      head +
      `<p class="root-network-note">当前 ${Number(state.dictInfo?.lexemeCount || 0)} 词词库中暂无其他同根词。这只是词库范围有限，不代表英语里没有同根词。</p>`;
  } else {
    const rows = siblings
      .map((sibling) => {
        const def = String(sibling.definitionCn || "").split("\n").join(" / ");
        return (
          `<div class="root-word"><strong>${escapeHtml(sibling.word)}</strong>` +
          `<small>${escapeHtml(posLabel(sibling.pos) || sibling.pos || "")}</small>` +
          `<p>${escapeHtml(def)}</p></div>`
        );
      })
      .join("");
    network.innerHTML = head + `<div class="root-network-list">${rows}</div>`;
  }
  network.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "nearest" });
}

async function openRootNetwork(part) {
  if (!state.current) return;
  try {
    const siblings = await state.storage.getRootSiblings(part, state.current.lexeme.key);
    renderRootNetwork(part, siblings);
  } catch (error) {
    console.error(error);
    showToast("同根词查询失败。", true);
  }
}

/* ------------------------------------------------------------
   Done view + queue refresh
   ------------------------------------------------------------ */

function renderScheduledBreak({ plan, now }) {
  const deck = currentDeck();
  const restEvery = state.settings.breakEvery;
  $("done-eyebrow").textContent = "SESSION PAUSED HERE";
  $("done-title").textContent = "本段计划完成，先休息一下";
  $("done-desc").textContent =
    `今日已完成 ${plan.completedToday} 张，达到每 ${restEvery} 张暂停一次的休息点。` +
    `「${deck.label}」还有 ${plan.queue.length} 张待完成；休息好后可以直接继续。`;
  $("done-new").textContent = String(plan.introducedToday);
  $("done-new-label").textContent = "今日新词";
  $("done-reviews").textContent = String(plan.completedToday);
  $("done-reviews-label").textContent = "今日评分";
  $("done-due-left").textContent = String(plan.queue.length);
  $("done-due-left-label").textContent = "剩余待完成";
  $("done-next").textContent =
    `下一次自动休息点：第 ${plan.completedToday + restEvery} 张。` +
    `点击“跳过休息，继续完成剩余背诵计划”后从下一张卡继续，不会重置进度。`;
  $("btn-skip-break").hidden = false;
  $("btn-done-refresh").hidden = true;
  if (plan.nextDueAt && plan.nextDueAt - now < 3600000) {
    $("done-next").textContent += ` 下一张到期复习约在 ${formatInterval(plan.nextDueAt - now)}后出现。`;
  }
  const panel = $("done-view");
  requestAnimationFrame(() => {
    panel.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  });
}

function renderDone({ plan, counts, logs, now }) {
  let title;
  let description;
  const deck = currentDeck();
  $("done-eyebrow").textContent = "TODAY'S PLAN COMPLETE";
  $("done-new-label").textContent = "今日新词";
  $("done-reviews-label").textContent = "今日评分";
  $("done-due-left-label").textContent = "顺延复习";
  $("btn-skip-break").hidden = true;
  $("btn-done-refresh").hidden = false;
  if (plan.taskLimitReached) {
    title = "今日任务量已完成";
    description =
      `已完成每日任务上限 ${plan.taskLimit} 张。` +
      (plan.duePostponed > 0
        ? `还有 ${plan.duePostponed} 张到期复习顺延，不会丢失；明天继续即可。`
        : "今天可以安心休息，明天继续。");
  } else if (plan.duePostponed > 0) {
    title = "已到今日复习上限";
    description = `今天上限内的内容已经完成。还有 ${plan.duePostponed} 张到期卡片顺延，不会丢失；明天可以继续，或在设置中提高上限。`;
  } else if (counts.remainingNew === 0) {
    title = `${deck.label} 的 ${Number(counts.lexemeTotal).toLocaleString("zh-CN")} 词已全部学完`;
    description = `「${deck.label}」范围内的所有词条都已接触过。接下来按 FSRS 的到期安排复习即可，不必再赶新词进度。`;
  } else if (plan.nextDueAt) {
    title = "这一轮先到这里";
    description = "今天安排的新词和当前到期复习已经清空。下一张复习会在到期后出现，可以先休息一下。";
  } else {
    title = "今日任务完成";
    description = "今天的新词与到期复习已清空。每天少量、多次回忆，比一次塞进很多词更可靠。";
  }
  $("done-title").textContent = title;
  $("done-desc").textContent = description;
  $("done-new").textContent = String(plan.introducedToday);
  $("done-reviews").textContent = String(logs.length);
  $("done-due-left").textContent = String(plan.duePostponed);
  if (plan.nextDueAt) {
    $("done-next").textContent =
      `下一次复习：${formatDueDate(plan.nextDueAt, now)}（还有 ${formatInterval(plan.nextDueAt - now)}）。` +
      (plan.nextDueAt - now < 3600000 ? "到时间后点“刷新今日队列”即可继续。" : "到时间后回来点击“刷新今日队列”。");
  } else if (plan.duePostponed > 0) {
    $("done-next").textContent = `当前顺延 ${plan.duePostponed} 张到期卡；可在“数据与设置”中调整每日任务上限或每日复习上限。`;
  } else {
    $("done-next").textContent = "当前没有更多到期卡片，今日已无待完成队列。";
  }
}

async function refreshUI({ advance = false, scrollToCard = false, allowBreak = false } = {}) {
  const snapshot = await fetchPlanSnapshot();
  if (!advance && !state.current) advance = true;
  updatePlanUI(snapshot);
  if (!advance) return snapshot;
  state.current = null;
  state.revealed = false;
  state.submitting = false;
  state.currentPreviews = new Map();
  if (snapshot.plan.queue.length > 0) {
    if (
      allowBreak &&
      shouldPauseForBreak({
        completedToday: snapshot.plan.completedToday,
        breakEvery: state.settings.breakEvery,
        remainingCards: snapshot.plan.queue.length,
      })
    ) {
      $("study-view").hidden = true;
      $("done-view").hidden = false;
      renderScheduledBreak(snapshot);
      clearEtymologyCard();
      return snapshot;
    }
    $("done-view").hidden = true;
    $("study-view").hidden = false;
    loadCard(snapshot.plan.queue[0], snapshot, { scrollToCard });
  } else {
    $("study-view").hidden = true;
    $("done-view").hidden = false;
    renderDone(snapshot);
    clearEtymologyCard();
  }
  return snapshot;
}

async function refreshQueueFromButton() {
  if (state.current && state.revealed) {
    showToast("请先完成当前卡片，再刷新队列。");
    return;
  }
  try {
    const snapshot = await refreshUI({ advance: true, scrollToCard: true });
    showToast(snapshot.plan.queue.length > 0 ? "今日队列已刷新" : "今日队列已清空");
  } catch (error) {
    console.error(error);
    showToast(`刷新失败：${error.message || error}`, true);
  }
}

async function skipScheduledBreak() {
  try {
    const snapshot = await refreshUI({ advance: true, scrollToCard: true });
    showToast(
      snapshot.plan.queue.length > 0 ? "已跳过休息，继续完成剩余计划" : "今日队列已清空",
    );
  } catch (error) {
    console.error(error);
    showToast(`继续学习失败：${error.message || error}`, true);
  }
}

/* ------------------------------------------------------------
   First-use onboarding
   ------------------------------------------------------------ */

function showOnboardingError(message) {
  const node = $("onboarding-error");
  node.textContent = message || "";
  node.hidden = !message;
}

function readOnboardingForm() {
  const totalRaw = $("onboarding-total").value.trim();
  const breakRaw = $("onboarding-break-every").value.trim();
  const total = Number(totalRaw);
  const breakEvery = Number(breakRaw);
  if (totalRaw === "" || !Number.isInteger(total) || total < 1 || total > MAX_TASKS_PER_DAY) {
    return { error: "每日单词数必须是 1–2000 之间的整数。" };
  }
  if (
    breakRaw === "" ||
    !Number.isInteger(breakEvery) ||
    breakEvery < 0 ||
    breakEvery > MAX_BREAK_INTERVAL
  ) {
    return { error: "休息间隔必须是 0–2000 之间的整数；0 表示不主动暂停。" };
  }
  if (breakEvery > 0 && breakEvery >= total) {
    return { error: "休息间隔必须小于每日单词数；不想主动暂停可以填 0。" };
  }
  return { totalCards: total, breakEvery };
}

function openOnboardingDialog() {
  $("onboarding-total").value = String(DEFAULT_ONBOARDING.totalCards);
  $("onboarding-break-every").value = String(DEFAULT_ONBOARDING.breakEvery);
  showOnboardingError("");
  const dialog = $("onboarding-dialog");
  if (!dialog.open) dialog.showModal();
  $("onboarding-total").focus();
}

async function maybeShowOnboarding() {
  const completed = await state.storage.getPreference(ONBOARDING_KEY, null);
  if (completed?.version === 1) return;
  if (await state.storage.hasLearningHistory()) return;
  openOnboardingDialog();
}

async function submitOnboarding(event) {
  event.preventDefault();
  const parsed = readOnboardingForm();
  if (parsed.error) {
    showOnboardingError(parsed.error);
    (parsed.error.startsWith("每日单词数")
      ? $("onboarding-total")
      : $("onboarding-break-every")
    ).focus();
    return;
  }
  try {
    const saved = await state.storage.setSettings(
      onboardingSettings(state.settings, {
        totalCards: parsed.totalCards,
        breakEvery: parsed.breakEvery,
      }),
    );
    await state.storage.setPreference(ONBOARDING_KEY, {
      version: 1,
      completedAt: new Date().toISOString(),
      totalCards: saved.dailyTaskLimit,
      breakEvery: saved.breakEvery,
    });
    scheduleCloudSync();
    state.settings = saved;
    $("onboarding-dialog").close();
    fillSettingsForm();
    await refreshUI({ advance: true, scrollToCard: false });
    showToast(
      saved.breakEvery > 0
        ? `每日目标 ${saved.dailyTaskLimit} 张，每 ${saved.breakEvery} 张休息一次`
        : `每日目标 ${saved.dailyTaskLimit} 张，不主动暂停`,
    );
  } catch (error) {
    console.error(error);
    showOnboardingError(`保存失败：${error.message || error}`);
  }
}

/* ------------------------------------------------------------
   Settings / backup / import / reset
   ------------------------------------------------------------ */

async function saveSettingsFromForm({ showMessage = true } = {}) {
  const next = readSettingsForm();
  const nextAi = readAiConfigForm();
  if (!isValidAiBaseUrl(nextAi.baseUrl)) {
    $("ai-base-url").setAttribute("aria-invalid", "true");
    $("ai-base-url").focus();
    throw new Error("API 地址格式不正确，请填写 HTTP(S) 地址，且不要包含账号密码、查询参数或 # 片段。");
  }
  const saved = await state.storage.setSettings(next);
  const savedAi = normalizeAiConfig(
    await state.storage.setPreference(AI_SERVICE_CONFIG_KEY, nextAi),
  );
  state.settings = saved;
  state.aiConfig = savedAi;
  state.aiKeyCleared = false;
  fillSettingsForm();
  fillAiForm();
  if (state.current) renderEtymology(state.current.lexeme);
  await refreshUI({ advance: !state.current });
  scheduleCloudSync();
  if (showMessage) showToast("设置已保存");
}

function openDialog(id) {
  const dialog = $(id);
  if (!dialog) return;
  if (id === "settings-dialog") {
    fillSettingsForm();
    fillAiForm();
    $("backup-status").textContent = "备份文件只保存在你选择的位置。";
    renderSyncUI();
  }
  if (!dialog.open) dialog.showModal();
}

function closeDialog(id) {
  const dialog = $(id);
  if (dialog?.open) dialog.close();
}

async function exportBackup() {
  await saveSettingsFromForm({ showMessage: false });
  const payload = await state.storage.exportData();
  const serialized = JSON.stringify(payload, null, 2);
  const blob = new Blob([serialized], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `wangquan-backup-${localDateString(Date.now())}.json`;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  $("backup-status").textContent =
    `已导出版本 v${payload.version} 备份：${payload.data.cards.length} 张卡片、` +
    `${payload.data.reviewLogs.length} 条评分，校验值 ${payload.checksum.slice(0, 19)}…`;
  showToast("备份已导出");
}

async function importBackupFile(file) {
  if (!file) return;
  if (state.syncing) {
    $("backup-status").textContent = "正在同步云端数据，请稍后再导入备份。";
    showToast("正在同步云端数据，请稍后再导入备份。", true);
    return;
  }
  const syncWarning = hasCloudSync()
    ? "当前设备已连接云同步；导入会断开本机同步并清除本地同步队列，云端数据不会被删除。"
    : "";
  const confirmed = window.confirm(
    `导入备份会覆盖当前浏览器中的卡片、评分记录、设置与界面显示偏好。${syncWarning}确认继续吗？`,
  );
  if (!confirmed) return;
  try {
    await detachCloudSyncForRestore();
    const text = await file.text();
    const summary = await state.storage.importData(text);
    state.settings = await state.storage.getSettings();
    state.aiConfig = normalizeAiConfig(
      await state.storage.getPreference(AI_SERVICE_CONFIG_KEY, DEFAULT_AI_CONFIG),
    );
    await reloadDeck();
    await reloadSidebarCards();
    fillSettingsForm();
    fillAiForm();
    applyRuntimeCapabilities();
    renderSyncUI();
    state.current = null;
    state.revealed = false;
    state.submitting = false;
    closeDialog("settings-dialog");
    await refreshUI({ advance: true, scrollToCard: true });
    showToast(`已恢复备份：${summary.cards} 张卡片、${summary.reviewLogs} 条评分`);
  } catch (error) {
    console.error(error);
    const message = error instanceof BackupError ? error.message : `导入失败：${error.message || error}`;
    $("backup-status").textContent = message;
    showToast(message, true);
  }
}

async function resetLearningData() {
  if (state.syncing) {
    showToast("正在同步云端数据，请稍后再重置。", true);
    return;
  }
  const syncWarning = hasCloudSync()
    ? "当前设备已连接云同步：重置会断开本机同步，云端旧进度不会删除；如果重新输入原同步码，旧进度可能再次出现。"
    : "";
  const confirmed = window.confirm(
    `确定要清空全部卡片与评分记录吗？此操作不可撤销，学习计划与界面显示偏好会保留。建议先导出备份。${syncWarning}`,
  );
  if (!confirmed) return;
  try {
    await detachCloudSyncForRestore();
    await state.storage.resetLearningData();
    state.current = null;
    state.revealed = false;
    state.submitting = false;
    closeDialog("settings-dialog");
    await refreshUI({ advance: true, scrollToCard: true });
    applyRuntimeCapabilities();
    renderSyncUI();
    showToast("学习数据已重置");
  } catch (error) {
    console.error(error);
    showToast(`重置失败：${error.message || error}`, true);
  }
}

/* ------------------------------------------------------------
   Event wiring
   ------------------------------------------------------------ */

function wireEvents() {
  $("btn-reveal").addEventListener("click", revealAnswer);
  $("deck-picker").addEventListener("click", (event) => {
    const button = event.target.closest("[data-deck]");
    if (button) selectDeck(button.dataset.deck);
  });
  $("btn-sidebar-customize").addEventListener("click", () => toggleSidebarCustomizer());
  $("btn-sidebar-customize-done").addEventListener("click", () => toggleSidebarCustomizer(false));
  document.querySelectorAll("input[data-sidebar-card]").forEach((input) => {
    input.addEventListener("change", () => {
      setSidebarCardVisible(input.dataset.sidebarCard, input.checked);
    });
  });

  document.querySelectorAll(".rate-btn").forEach((button) => {
    button.addEventListener("click", () => submitRating(Number(button.dataset.rating)));
  });

  $("parts-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-root-part]");
    if (button) openRootNetwork(button.dataset.rootPart);
  });

  $("root-network").addEventListener("click", (event) => {
    if (event.target.closest('[data-action="close-root"]')) {
      $("root-network").hidden = true;
    }
  });

  $("btn-settings").addEventListener("click", () => openDialog("settings-dialog"));
  $("btn-info").addEventListener("click", () => openDialog("info-dialog"));
  $("btn-done-info").addEventListener("click", () => openDialog("info-dialog"));
  $("btn-generate-hook").addEventListener("click", () => {
    generateCurrentHook();
  });
  $("btn-generate-origin-explanation").addEventListener("click", () => {
    generateCurrentOriginExplanation();
  });
  $("btn-refresh").addEventListener("click", refreshQueueFromButton);
  $("btn-done-refresh").addEventListener("click", refreshQueueFromButton);
  $("btn-skip-break").addEventListener("click", () => {
    skipScheduledBreak();
  });

  document.querySelectorAll("[data-close]").forEach((button) => {
    button.addEventListener("click", () => closeDialog(button.dataset.close));
  });
  document.querySelectorAll("dialog.modal").forEach((dialog) => {
    dialog.addEventListener("click", (event) => {
      if (dialog.id === "onboarding-dialog") return;
      if (event.target === dialog) dialog.close();
    });
  });
  $("onboarding-dialog").addEventListener("cancel", (event) => {
    event.preventDefault();
  });

  ["setting-new", "setting-review", "setting-task-limit", "setting-break-every", "setting-exam"].forEach((id) => {
    $(id).addEventListener("input", () => {
      state.settingsFormDirty = true;
      updateSettingsPreview();
    });
  });
  document.querySelectorAll("[data-preset]").forEach((button) => {
    button.addEventListener("click", () => {
      const preset = STUDY_PRESETS[button.dataset.preset];
      if (!preset) return;
      $("setting-new").value = preset.dailyNewWords;
      $("setting-review").value = preset.dailyReviewLimit;
      $("setting-task-limit").value = preset.dailyTaskLimit;
      updateSettingsPreview();
      state.settingsFormDirty = true;
      showToast("已填入预设，点击“保存设置”后生效");
    });
  });

  ["onboarding-total", "onboarding-break-every"].forEach((id) => {
    $(id).addEventListener("input", () => showOnboardingError(""));
  });
  $("onboarding-form").addEventListener("submit", submitOnboarding);

  $("ai-key").addEventListener("input", () => {
    if ($("ai-key").value.trim()) state.aiKeyCleared = false;
    updateAiKeyStatus();
  });
  $("btn-clear-ai-key").addEventListener("click", () => {
    $("ai-key").value = "";
    state.aiKeyCleared = Boolean(state.aiConfig.apiKey);
    updateAiKeyStatus();
  });

  $("settings-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await saveSettingsFromForm();
      closeDialog("settings-dialog");
    } catch (error) {
      console.error(error);
      showToast(`保存设置失败：${error.message || error}`, true);
    }
  });

  $("btn-export").addEventListener("click", async () => {
    try {
      await exportBackup();
    } catch (error) {
      console.error(error);
      showToast(`导出失败：${error.message || error}`, true);
    }
  });

  $("import-file").addEventListener("change", async (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    try {
      await importBackupFile(file);
    } finally {
      input.value = "";
    }
  });

  $("btn-reset").addEventListener("click", resetLearningData);

  $("btn-sync-create").addEventListener("click", () => {
    void createCloudSpaceFlow();
  });
  $("btn-sync-join").addEventListener("click", () => {
    void joinCloudSpaceFlow();
  });
  $("sync-code-input").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void joinCloudSpaceFlow();
    }
  });
  $("btn-sync-now").addEventListener("click", () => {
    void syncNow({ manual: true });
  });
  $("btn-sync-disconnect").addEventListener("click", () => {
    void disconnectCloudSync();
  });
  $("btn-sync-copy").addEventListener("click", () => {
    void copySyncCode();
  });
  window.addEventListener("online", () => scheduleCloudSync(100));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) scheduleCloudSync(250);
  });

  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (!state.current || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const typing = target?.closest("input, textarea, select, [contenteditable='true']");
    if (typing) return;
    if (!state.revealed) {
      const onControl = target?.closest("button, a, summary, [role='button']");
      if (event.code === "Space" && !onControl) {
        event.preventDefault();
        revealAnswer();
      }
      return;
    }
    if (["1", "2", "3", "4"].includes(event.key)) {
      event.preventDefault();
      submitRating(Number(event.key));
    }
  });
}

/* ------------------------------------------------------------
   Boot
   ------------------------------------------------------------ */

const LOCAL_BRIDGE_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function guessAiBridgeAvailable() {
  return LOCAL_BRIDGE_HOSTS.has(window.location.hostname);
}

async function detectAiBridge() {
  if (navigator.onLine === false) return false;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(window.location.href, {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal,
    });
    return response.headers.get("x-word-origin-app") === "word-origin";
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

function canDecompressGzip() {
  try {
    new DecompressionStream("gzip");
    return true;
  } catch {
    return false;
  }
}

function isGzip(bytes) {
  return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

async function decompressGzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readDictionaryArtifact(relativePath) {
  const url = new URL(relativePath, document.baseURI).href;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`词库文件读取失败（HTTP ${response.status}）：${relativePath}`);
  }
  const received = new Uint8Array(await response.arrayBuffer());
  if (!isGzip(received)) {
    // Raw fallback, or a host that transparently decoded the .gz response.
    return { bytes: received, compressedBytes: received, url };
  }
  if (!canDecompressGzip()) throw new Error("当前浏览器不支持 gzip 流式解压。");
  return {
    bytes: await decompressGzip(received),
    compressedBytes: received,
    url,
  };
}

async function loadFullDictionaryArtifact() {
  if (canDecompressGzip()) {
    try {
      return await readDictionaryArtifact("./data/dict.runtime.sqlite.gz");
    } catch (error) {
      console.warn("压缩词库读取失败，改用未压缩词库", error);
    }
  }
  return readDictionaryArtifact("./data/dict.sqlite");
}

async function loadBootstrapDictionaryArtifact() {
  if (!canDecompressGzip()) return null;
  try {
    return await readDictionaryArtifact("./data/dict.bootstrap.sqlite.gz");
  } catch (error) {
    console.warn("快速启动词库读取失败，将等待完整词库", error);
    return null;
  }
}

function transferableBuffer(bytes) {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function cacheDictionaryInWorker(worker, artifact) {
  if (!worker || !artifact) return;
  const payload = transferableBuffer(artifact.compressedBytes || artifact.bytes);
  worker.postMessage({ type: "CACHE_DICTIONARY", url: artifact.url, payload }, [payload]);
}

async function registerPwa(aiBridgePromise, dictionaryCache = {}) {
  const available = await aiBridgePromise;
  if (state.aiBridgeAvailable !== available) {
    state.aiBridgeAvailable = available;
    applyRuntimeCapabilities();
  }
  if (available) return;
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    const worker = registration.active || navigator.serviceWorker.controller;
    if (!worker) return;
    cacheDictionaryInWorker(worker, dictionaryCache.initial);
    if (dictionaryCache.full) {
      void dictionaryCache.full
        .then((artifact) => cacheDictionaryInWorker(worker, artifact))
        .catch(() => {});
    }
  } catch (error) {
    console.warn("PWA 离线缓存注册失败", error);
  }
}

async function boot() {
  try {
    // Open at the page heading and sidebar customizer, not at a browser-restored
    // mid-card scroll position from the previous visit.
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
    if (typeof window.initSqlJs !== "function") throw new Error("sql.js 脚本未加载。");
    if (!window.FSRS || typeof window.FSRS.DefaultScheduler !== "function") {
      throw new Error("ts-fsrs 脚本未加载。");
    }
    state.aiBridgeAvailable = guessAiBridgeAvailable();
    const aiBridgePromise = detectAiBridge();
    const runtimePromise = Promise.all([
      window.initSqlJs({ locateFile: (file) => `./vendor/sql.js/${file}` }),
      // The plan specifies FSRS-6.  ts-fsrs 6.x now defaults to FSRS-7, so pin
      // FSRS-6 explicitly while keeping the library's official preset weights
      // and target retention at 0.9.
      window.FSRS.DefaultScheduler({
        version: "FSRS-6",
        desiredRetention: 0.9,
      }),
    ]);
    void runtimePromise.catch(() => {});
    // Decide which dictionary to load before the WASM/FSRS downloads finish.
    // Opening IndexedDB is fast and lets the tiny bootstrap file start
    // downloading in parallel with the application shell.
    const persistence = await openUserPersistence();
    state.persistenceBackend = persistence.backend;
    const userBytes = await persistence.load();

    let dictionaryArtifact = null;
    let fullDictionaryPromise = null;
    let offlineCache = null;
    if (userBytes && userBytes.length) {
      // Returning learners may have due cards from any part of the dictionary,
      // so they wait for the complete (compressed) file before showing cards.
      dictionaryArtifact = await loadFullDictionaryArtifact();
      offlineCache = { initial: dictionaryArtifact, full: null };
    } else {
      const bootstrapArtifact = await loadBootstrapDictionaryArtifact();
      if (bootstrapArtifact) {
        // New learners can start immediately from the 600-words-per-scope
        // bootstrap while the complete dictionary downloads in the background.
        dictionaryArtifact = bootstrapArtifact;
        fullDictionaryPromise = loadFullDictionaryArtifact();
        void fullDictionaryPromise.catch(() => {});
        offlineCache = { initial: bootstrapArtifact, full: fullDictionaryPromise };
      } else {
        dictionaryArtifact = await loadFullDictionaryArtifact();
        offlineCache = { initial: dictionaryArtifact, full: null };
      }
    }
    const [SQL, scheduler] = await runtimePromise;

    const storage = await SqlJsStorage.create({
      SQL,
      dictBytes: dictionaryArtifact.bytes,
      userBytes,
      scheduler,
      persistUser: (bytes) => persistence.save(bytes),
    });
    let fullDictionaryReady = null;
    if (fullDictionaryPromise) {
      fullDictionaryReady = storage.promoteToFullDictionary(
        fullDictionaryPromise.then((artifact) => artifact.bytes),
      );
      fullDictionaryReady.catch((error) => {
        console.warn("完整词库后台载入失败，当前继续使用快速启动词库", error);
        if (state.storage === storage) {
          showToast("完整词库下载失败，部分词条稍后才可用；请检查网络后刷新重试。", true);
        }
      });
    }
    state.scheduler = scheduler;
    state.storage = storage;
    state.dictInfo = storage.getDictionaryInfo();
    state.settings = await storage.getSettings();
    state.syncConfig = loadSyncConfig();
    storage.setSyncActive(hasCloudSync());
    state.aiConfig = normalizeAiConfig(
      await storage.getPreference(AI_SERVICE_CONFIG_KEY, DEFAULT_AI_CONFIG),
    );
    await reloadDeck();
    await reloadSidebarCards();

    renderStaticInfo();
    fillSettingsForm();
    fillAiForm();
    applyRuntimeCapabilities();
    renderDeckPicker();
    wireEvents();
    $("loading-view").hidden = true;
    $("study-view").hidden = false;
    window.scrollTo(0, 0);
    await refreshUI({ advance: true, scrollToCard: false });
    void registerPwa(aiBridgePromise, offlineCache);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => window.scrollTo(0, 0));
    await maybeShowOnboarding();
    if (fullDictionaryReady) {
      void fullDictionaryReady
        .then(async () => {
          if (state.storage !== storage || $("onboarding-dialog").open) return;
          state.dictInfo = storage.getDictionaryInfo();
          await refreshUI({ advance: !state.current, scrollToCard: false });
        })
        .catch(() => {});
    }
    if (hasCloudSync()) scheduleCloudSync(600);
  } catch (error) {
    console.error(error);
    $("loading-view").hidden = true;
    $("error-message").textContent = error?.message || String(error);
    $("error-view").hidden = false;
  }
}

boot();
