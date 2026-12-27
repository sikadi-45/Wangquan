// Pure product rules shared by the browser app and Node tests.

export const APP_VERSION = "0.7.0";
export const PARAM_VERSION = "ts-fsrs@6.0.1:FSRS-6:retention=0.9";
export const TASK_TYPE = "recognition";

export const DEFAULT_SETTINGS = Object.freeze({
  dailyNewWords: 20,
  dailyReviewLimit: 120,
  dailyTaskLimit: 600,
  breakEvery: 0,
  examDate: "",
});

export const MAX_NEW_PER_DAY = 600;
export const MAX_REVIEW_PER_DAY = 2000;
export const MAX_TASKS_PER_DAY = 2000;
export const MAX_BREAK_INTERVAL = MAX_TASKS_PER_DAY;
export const STUDY_PRESETS = Object.freeze({
  light: Object.freeze({ dailyNewWords: 20, dailyReviewLimit: 120, dailyTaskLimit: 600 }),
  balanced600: Object.freeze({ dailyNewWords: 150, dailyReviewLimit: 600, dailyTaskLimit: 600 }),
  sprint600: Object.freeze({ dailyNewWords: 600, dailyReviewLimit: 600, dailyTaskLimit: 600 }),
});
export const SIDEBAR_CARDS_KEY = "sidebarCards";
export const SIDEBAR_CARD_KEYS = Object.freeze([
  "dailyPlan",
  "etymology",
  "nextReview",
  "howItWorks",
  "deckSelector",
]);
export const DEFAULT_SIDEBAR_CARDS = Object.freeze({
  dailyPlan: true,
  etymology: true,
  nextReview: true,
  howItWorks: true,
  deckSelector: true,
});

/**
 * Legacy fallback metadata for a dictionary without wordlist tables.  New
 * dictionaries are authoritative: their selectable scopes come from the
 * wordlist / wordlist_member index and may include imported lists such as the
 * complete Kaoyan vocabulary list.
 */
export const DECKS = Object.freeze([
  Object.freeze({ id: "all", label: "全部词库", title: "综合范围", tag: null }),
  Object.freeze({ id: "cet4", label: "CET4", title: "大学英语四级", tag: "cet4" }),
  Object.freeze({ id: "cet6", label: "CET6", title: "大学英语六级", tag: "cet6" }),
  Object.freeze({ id: "ielts", label: "雅思 IELTS", title: "雅思", tag: "ielts" }),
]);
export const DEFAULT_DECK = "all";
export const SELECTED_DECK_KEY = "selectedDeck";
export const ONBOARDING_KEY = "studyOnboarding";
export const DEFAULT_ONBOARDING = Object.freeze({ totalCards: 20, breakEvery: 10 });

export function normalizeDeckId(value, decks = DECKS) {
  return decks.some((deck) => deck.id === value) ? value : DEFAULT_DECK;
}

export const AI_SERVICE_CONFIG_KEY = "aiServiceConfig";
export const DEFAULT_AI_CONFIG = Object.freeze({
  apiKey: "",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  // Master permission for any AI call.  Individual services are triggered from
  // inside a word card and never run unless the user clicks their own button.
  enabled: false,
});

function aiBaseUrlCandidate(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  return /^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
}

export function isValidAiBaseUrl(value) {
  const candidate = aiBaseUrlCandidate(value);
  if (!candidate) return false;
  try {
    const url = new URL(candidate);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      return false;
    }
    return !(url.search || url.hash);
  } catch {
    return false;
  }
}

function normalizeAiBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return DEFAULT_AI_CONFIG.baseUrl;
  const candidate = aiBaseUrlCandidate(raw);
  if (!isValidAiBaseUrl(candidate)) return raw; // never silently redirect a user's key
  const url = new URL(candidate);
  return url.toString().replace(/\/+$/, "");
}

/** API settings stay local to this browser; backups intentionally omit them. */
export function normalizeAiConfig(input = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const legacyEnabled = source.services?.memoryHooks === true;
  return {
    apiKey: String(source.apiKey || "").trim().slice(0, 512),
    baseUrl: normalizeAiBaseUrl(source.baseUrl),
    model: String(source.model || "").trim().slice(0, 100) || DEFAULT_AI_CONFIG.model,
    enabled: typeof source.enabled === "boolean" ? source.enabled : legacyEnabled,
  };
}

export function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function normalizeSettings(input = {}) {
  return {
    dailyNewWords: clampInteger(input.dailyNewWords, 1, MAX_NEW_PER_DAY, DEFAULT_SETTINGS.dailyNewWords),
    dailyReviewLimit: clampInteger(input.dailyReviewLimit, 1, MAX_REVIEW_PER_DAY, DEFAULT_SETTINGS.dailyReviewLimit),
    dailyTaskLimit: clampInteger(input.dailyTaskLimit, 1, MAX_TASKS_PER_DAY, DEFAULT_SETTINGS.dailyTaskLimit),
    breakEvery: clampInteger(input.breakEvery, 0, MAX_BREAK_INTERVAL, DEFAULT_SETTINGS.breakEvery),
    examDate: /^\d{4}-\d{2}-\d{2}$/.test(String(input.examDate || "")) ? String(input.examDate) : "",
  };
}

/**
 * First-use onboarding treats the user's daily target as the total number of
 * cards (new + due review).  Expand the new-word allowance so a new profile
 * actually has enough eligible cards, while retaining a review allowance that
 * can fill a larger daily target once reviews exist.
 */
export function onboardingSettings(currentSettings, { totalCards, breakEvery } = {}) {
  const current = normalizeSettings(currentSettings);
  const total = clampInteger(totalCards, 1, MAX_TASKS_PER_DAY, DEFAULT_ONBOARDING.totalCards);
  const requestedBreak = clampInteger(breakEvery, 0, MAX_BREAK_INTERVAL, DEFAULT_ONBOARDING.breakEvery);
  return normalizeSettings({
    ...current,
    dailyNewWords: Math.min(total, MAX_NEW_PER_DAY),
    dailyReviewLimit: Math.max(current.dailyReviewLimit, total),
    dailyTaskLimit: total,
    breakEvery: total > 1 ? Math.min(requestedBreak, total - 1) : 0,
  });
}

/** A break only makes sense when the user has completed a whole segment and
 * still has cards left in today's selected-range queue. */
export function shouldPauseForBreak({ completedToday, breakEvery, remainingCards } = {}) {
  const completed = Number(completedToday);
  const every = Number(breakEvery);
  const remaining = Number(remainingCards);
  return (
    Number.isInteger(completed) &&
    Number.isInteger(every) &&
    completed > 0 &&
    remaining > 0 &&
    every > 0 &&
    completed % every === 0
  );
}

/** Right-column cards can be shown or hidden independently by the user. */
export function normalizeSidebarCards(input = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const normalized = { ...DEFAULT_SIDEBAR_CARDS };
  for (const key of SIDEBAR_CARD_KEYS) {
    if (typeof source[key] === "boolean") normalized[key] = source[key];
  }
  return normalized;
}

/** Local calendar-day boundaries, safe across DST changes. */
export function localDayBounds(nowMs) {
  const date = new Date(nowMs);
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const end = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
  return [start, end];
}

export function localDateString(nowMs) {
  const date = new Date(nowMs);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function calendarDaysUntil(dateString, nowMs) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateString || ""))) return null;
  const [year, month, day] = dateString.split("-").map(Number);
  const target = new Date(year, month - 1, day);
  if (
    Number.isNaN(target.getTime()) ||
    target.getFullYear() !== year ||
    target.getMonth() !== month - 1 ||
    target.getDate() !== day
  ) {
    return null;
  }
  const now = new Date(nowMs);
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const targetUtc = Date.UTC(year, month - 1, day);
  return Math.round((targetUtc - todayUtc) / 86400000);
}

/**
 * New-word quota for today: a configured default, or the pace implied by an
 * exam date and the remaining unseen lexemes.  Capped so a late exam date
 * cannot create a runaway new-word day by accident.
 */
export function calculateNewTarget({ examDate, nowMs, remainingNew, configuredNew, maxNew = MAX_NEW_PER_DAY }) {
  const fallback = clampInteger(configuredNew, 1, MAX_NEW_PER_DAY, DEFAULT_SETTINGS.dailyNewWords);
  const daysLeft = calendarDaysUntil(examDate, nowMs);
  if (!daysLeft || daysLeft <= 0 || remainingNew <= 0) {
    return { target: fallback, daysLeft: daysLeft && daysLeft > 0 ? daysLeft : null, mode: "fixed" };
  }
  const target = Math.min(maxNew, Math.max(1, Math.ceil(remainingNew / daysLeft)));
  return { target, daysLeft, mode: "exam" };
}

/** Short label for a due interval, used on the four rating buttons. */
export function formatInterval(ms) {
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "现在";
  const seconds = ms / 1000;
  if (seconds < 60) return "<1 分钟";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} 分钟`;
  if (seconds < 86400) return `${Math.max(1, Math.round(seconds / 3600))} 小时`;
  const days = seconds / 86400;
  if (days < 30) {
    return `${days < 10 ? Math.round(days * 10) / 10 : Math.round(days)} 天`;
  }
  if (days < 365) return `${Math.round(days / 30)} 个月`;
  return `${Math.round((days / 365) * 10) / 10} 年`;
}

export function formatClock(ms) {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function formatDueDate(ms, nowMs) {
  const date = new Date(ms);
  const now = new Date(nowMs);
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `今天 ${formatClock(ms)}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (date.getFullYear() === tomorrow.getFullYear() && date.getMonth() === tomorrow.getMonth() && date.getDate() === tomorrow.getDate()) {
    return `明天 ${formatClock(ms)}`;
  }
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function stateLabel(state) {
  return ["新词", "学习中", "复习", "重学"][Number(state)] || "卡片";
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Natural-language label for a relation from the current word back to a source. */
export function relationLabel(relType) {
  return { inherited: "继承自", borrowed: "借自", derived: "派生自" }[relType] || relType;
}

export function sourceLabel(source) {
  return { dict: "词典原文", manual: "人工复核", ai: "AI 生成" }[source] || source || "未知出处";
}

export function posLabel(pos) {
  return {
    n: "名词",
    v: "动词",
    adj: "形容词",
    adv: "副词",
    prep: "介词",
    conj: "连词",
    pron: "代词",
    det: "限定词",
    num: "数词",
    intj: "感叹词",
    art: "冠词",
    aux: "助动词",
    abbr: "缩写",
    name: "专名",
    prop: "专名",
    phrase: "短语",
    other: "其他",
  }[pos] || pos || "";
}
