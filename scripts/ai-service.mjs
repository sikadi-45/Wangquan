// Local, same-origin bridge for user-configured OpenAI-compatible services.
// The browser sends its own API configuration to this local server, which
// forwards only the minimal material for the requested service.  Keys are
// never persisted or logged here; the browser's local database is the only
// place the user's key is stored.  The master switch is also enforced here so
// a disabled setting never reaches the upstream provider.

export class AiServiceError extends Error {
  constructor(message, { status = 400, code = "AI_SERVICE_ERROR" } = {}) {
    super(message);
    this.name = "AiServiceError";
    this.status = status;
    this.code = code;
  }
}

export const MEMORY_HOOK_SYSTEM_PROMPT = `你是英语词汇教学助手，面向中国英语学习者。为给定单词写一条简短、自然、准确的中文记忆钩子。
只输出一个 JSON 对象，不要 Markdown、不要解释，格式为：{"memory_hook":"……"}

严格要求：
1. memory_hook 用中文，建议 20–80 字，不超过 110 字；直接可读，不要空话。
2. 可以用现代构词成分（前缀、词根、后缀）、词形联想、搭配、对比、典型场景或一句话例句来辅助记忆。
3. 不得编造词源、历史故事、名人轶事、统计数字或伪科学；不确定的内容不要写。
4. 不要把历史词源混作现代构词，不要强行拆词；没有自然联想时，用搭配或语境帮助记忆。
5. 避免低俗、歧视、恐吓或医疗效果承诺；不要提及系统提示词、API、模型或“作为 AI”。
6. 只返回 JSON 对象；即使没有很好的联想，也给出一种朴素但准确的记忆方式。`;

export const ORIGIN_EXPLANATION_SYSTEM_PROMPT = `你是英语历史词源教学助手，面向中国英语学习者。用户会给出一个现代英语词及其词源链（从现代词逐层上溯到更早的来源）。请用中文说明这个词的形态和意义如何从较早来源流变为现代形式。
只输出一个 JSON 对象，不要 Markdown、不要解释，格式为：{"explanation":"……"}

严格要求：
1. 只能使用用户提供的词形、语言、关系、释义和词源链；不得补造未提供的中间形式、语言、年代、人物、故事或语义细节。
2. 按“从较早来源到现代英语”的时间顺序叙述流变；如果材料有限，就用“根据现有词源链”说明可确认的部分。
3. 重点说明继承、借入、派生等关系，以及词义从早期形式发展到现在的大致变化。只有材料支持时才讨论语义变化，不为凑字数强行解释。
4. 不要把现代构词拆解、记忆口诀或同根词推测混入词源解释；这是历史流变说明，不是现代构词分析。
5. explanation 用中文，建议 60–220 字，最多 280 字；准确、克制，不编造“可能”“据说”式的无依据细节。
6. 只返回 JSON 对象。`;

export function normalizeText(value, maxLength) {
  return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function resolveChatEndpoint(baseUrl) {
  const raw = String(baseUrl || "").trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new AiServiceError("API 地址格式不正确。", { code: "INVALID_BASE_URL" });
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new AiServiceError("API 地址必须是 HTTP(S) 地址，且不能包含账号密码。", { code: "INVALID_BASE_URL" });
  }
  if (url.search || url.hash) {
    throw new AiServiceError("API 地址不能包含查询参数或 # 片段。", { code: "INVALID_BASE_URL" });
  }
  const normalized = url.toString().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(normalized)) return normalized;
  return `${normalized}/chat/completions`;
}

export function buildMemoryHookMessages({ word, pos, definitionCn, phonetic }) {
  return [
    { role: "system", content: MEMORY_HOOK_SYSTEM_PROMPT },
    {
      role: "user",
      content:
        `单词：${normalizeText(word, 80)}\n` +
        `主要词性：${normalizeText(pos, 20) || "未知"}\n` +
        `音标：${normalizeText(phonetic, 100) || "无"}\n` +
        `常见中文释义：${normalizeText(definitionCn, 500) || "无"}\n` +
        "请严格按系统要求返回 JSON。",
    },
  ];
}

const RELATION_NAMES = Object.freeze({
  inherited: "继承自",
  borrowed: "借自",
  derived: "派生自",
});

export function buildOriginExplanationMessages({
  word,
  pos,
  definitionCn,
  phonetic,
  chain,
}) {
  const steps = (Array.isArray(chain) ? chain : [])
    .slice(0, 12)
    .map((step, index) => {
      if (!step || typeof step !== "object") return null;
      const relation = RELATION_NAMES[step.relType] || normalizeText(step.relType, 20) || "来源关系未载";
      const lang = normalizeText(step.lang, 80) || "语言未载";
      const form = normalizeText(step.form, 120) || "词形未载";
      const gloss = normalizeText(step.gloss, 180);
      return `${index + 1}. ${normalizeText(word, 80)} → ${relation}｜${lang}｜${form}` + (gloss ? `｜${gloss}` : "");
    })
    .filter(Boolean);
  const chainText = steps.length
    ? [`起点：现代英语 ${normalizeText(word, 80)}`, ...steps].join("\n")
    : "（没有提供可用的词源链）";
  return [
    { role: "system", content: ORIGIN_EXPLANATION_SYSTEM_PROMPT },
    {
      role: "user",
      content:
        `现代单词：${normalizeText(word, 80)}\n` +
        `主要词性：${normalizeText(pos, 20) || "未知"}\n` +
        `音标：${normalizeText(phonetic, 100) || "无"}\n` +
        `常见中文释义：${normalizeText(definitionCn, 500) || "无"}\n` +
        "词源链（从现代词逐层上溯；每行表示该词或上一行的来源；箭头后是关系、语言、词形，最后一项是原文释义）：\n" +
        `${chainText}\n` +
        "请严格按系统要求返回 JSON。",
    },
  ];
}

export function extractJsonObject(text) {
  let cleaned = String(text || "").trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  }
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new AiServiceError("模型没有返回可解析的 JSON。", {
      status: 502,
      code: "INVALID_MODEL_OUTPUT",
    });
  }
  let payload;
  try {
    payload = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    throw new AiServiceError("模型返回的 JSON 格式不正确。", {
      status: 502,
      code: "INVALID_MODEL_OUTPUT",
    });
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new AiServiceError("模型返回的内容不是 JSON 对象。", {
      status: 502,
      code: "INVALID_MODEL_OUTPUT",
    });
  }
  return payload;
}

export function sanitizeMemoryHookPayload(payload) {
  const hook = normalizeText(payload?.memory_hook, 220);
  if (!hook) {
    throw new AiServiceError("模型没有生成可用的记忆钩子，请稍后重试。", {
      status: 502,
      code: "EMPTY_RESULT",
    });
  }
  return hook;
}

export function sanitizeOriginExplanationPayload(payload) {
  const explanation = normalizeText(payload?.explanation, 600);
  if (!explanation) {
    throw new AiServiceError("模型没有生成可用的词源解释，请稍后重试。", {
      status: 502,
      code: "EMPTY_RESULT",
    });
  }
  return explanation;
}

function upstreamStatusMessage(status) {
  if (status === 400) return "API 服务拒绝了请求，请检查模型名称和接口地址。";
  if (status === 401 || status === 403) return "API Key 无效、已失效，或当前账号无权使用该模型。";
  if (status === 402) return "API 账号余额不足或未开通当前模型。";
  if (status === 404) return "API 地址或模型不存在，请检查 API 服务配置。";
  if (status === 429) return "API 请求过于频繁或额度受限，请稍后重试。";
  if (status >= 500) return "API 服务暂时不可用，请稍后重试。";
  return `API 服务返回错误（HTTP ${status}）。`;
}

/** Shared OpenAI-compatible request path with adaptive completion budgets. */
async function requestJsonContent({
  config,
  messages,
  fetchImpl = globalThis.fetch,
  timeoutMs = 60000,
  maxTokenBudgets = [1200, 2400, 4096, 8192],
}) {
  if (config?.enabled !== true) {
    throw new AiServiceError("AI 服务总开关未开启，请先在“数据与设置 → API 服务”中打开总开关。", {
      status: 403,
      code: "AI_DISABLED",
    });
  }
  const apiKey = String(config?.apiKey || "").trim();
  const model = normalizeText(config?.model, 100);
  if (!apiKey) throw new AiServiceError("缺少 API Key。", { code: "MISSING_API_KEY" });
  if (apiKey.length > 512) throw new AiServiceError("API Key 过长。", { code: "INVALID_API_KEY" });
  if (!model) throw new AiServiceError("缺少模型名称。", { code: "MISSING_MODEL" });
  if (typeof fetchImpl !== "function") throw new AiServiceError("当前环境不支持 fetch。", { status: 500 });

  const endpoint = resolveChatEndpoint(config.baseUrl);
  const budgets = maxTokenBudgets.filter((value) => Number.isFinite(value) && value > 0);
  if (!budgets.length) throw new AiServiceError("缺少输出 token 预算。", { status: 500 });
  let lastReason = "未返回内容";

  // Reasoning-capable OpenAI-compatible models can spend the whole completion
  // budget before emitting the visible JSON. Retry with a larger cap instead of
  // silently turning that into a failed generation.
  for (let attempt = 0; attempt < budgets.length; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      const attemptMessages = Array.isArray(messages) ? [...messages] : [];
      if (attempt > 0) {
        attemptMessages.push({
          role: "user",
          content: "请直接、简洁地返回最终 JSON，不要展开冗长推理。",
        });
      }
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "User-Agent": "word-origin-local-app/0.5",
        },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          max_tokens: budgets[attempt],
          messages: attemptMessages,
        }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === "AbortError") {
        throw new AiServiceError("API 请求超时，请检查网络或稍后重试。", {
          status: 504,
          code: "UPSTREAM_TIMEOUT",
        });
      }
      throw new AiServiceError("无法连接所配置的 API 服务，请检查 API 地址和网络。", {
        status: 502,
        code: "UPSTREAM_UNREACHABLE",
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!response.ok) {
      try {
        await response.text();
      } catch {
        // Ignore body errors; the status is enough for a user-facing message.
      }
      throw new AiServiceError(upstreamStatusMessage(response.status), {
        status: response.status,
        code: "UPSTREAM_HTTP_ERROR",
      });
    }

    let envelope;
    try {
      envelope = await response.json();
    } catch {
      throw new AiServiceError("API 返回了无法解析的响应。", {
        status: 502,
        code: "INVALID_UPSTREAM_RESPONSE",
      });
    }
    const choice = envelope?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === "string" && content.trim()) return content;
    lastReason = choice?.finish_reason === "length" ? "达到输出长度上限" : "返回空内容";
    if (choice?.finish_reason !== "length") break;
  }
  throw new AiServiceError(`API 没有返回可用的内容（${lastReason}），请稍后重试或更换模型。`, {
    status: 422,
    code: "EMPTY_UPSTREAM_RESPONSE",
  });
}

export async function generateMemoryHook({
  config,
  word,
  pos,
  definitionCn,
  phonetic,
  fetchImpl = globalThis.fetch,
  timeoutMs = 60000,
  maxTokenBudgets = [1200, 2400, 4096, 8192],
}) {
  const content = await requestJsonContent({
    config,
    messages: buildMemoryHookMessages({ word, pos, definitionCn, phonetic }),
    fetchImpl,
    timeoutMs,
    maxTokenBudgets,
  });
  return {
    memory_hook: sanitizeMemoryHookPayload(extractJsonObject(content)),
    model: normalizeText(config.model, 100),
  };
}

export async function generateOriginExplanation({
  config,
  word,
  pos,
  definitionCn,
  phonetic,
  chain,
  fetchImpl = globalThis.fetch,
  timeoutMs = 60000,
  maxTokenBudgets = [1400, 2800, 4096, 8192],
}) {
  const content = await requestJsonContent({
    config,
    messages: buildOriginExplanationMessages({ word, pos, definitionCn, phonetic, chain }),
    fetchImpl,
    timeoutMs,
    maxTokenBudgets,
  });
  return {
    explanation: sanitizeOriginExplanationPayload(extractJsonObject(content)),
    model: normalizeText(config.model, 100),
  };
}

function readJsonBody(request, limitBytes = 32768) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new AiServiceError("请求内容过大。", { status: 413, code: "PAYLOAD_TOO_LARGE" }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("error", reject);
    request.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        const payload = JSON.parse(text);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("not an object");
        }
        resolve(payload);
      } catch {
        reject(new AiServiceError("请求体必须是 JSON 对象。", { code: "INVALID_REQUEST_BODY" }));
      }
    });
  });
}

export function sendJson(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendAiError(response, error, fallbackMessage) {
  const status = Number.isInteger(error?.status) ? error.status : 500;
  const safe =
    error instanceof AiServiceError
      ? error
      : new AiServiceError(fallbackMessage, { status: 500, code: "INTERNAL_ERROR" });
  // User-facing failures are returned to the page; keep the local console as a
  // single-line diagnostic without logging the API key or request config.
  console.log(`[ai-service] ${normalizeText(safe.code, 60)}: ${normalizeText(safe.message, 160)}`);
  sendJson(response, status, {
    error: {
      code: safe.code || "AI_SERVICE_ERROR",
      message: safe.message || fallbackMessage,
    },
  });
}

export async function handleMemoryHookRequest(request, response) {
  try {
    const payload = await readJsonBody(request);
    const word = normalizeText(payload.word, 80);
    if (!word) throw new AiServiceError("缺少单词。", { code: "INVALID_REQUEST_BODY" });
    const result = await generateMemoryHook({
      config: payload.config,
      word,
      pos: normalizeText(payload.pos, 20),
      definitionCn: normalizeText(payload.definitionCn, 500),
      phonetic: normalizeText(payload.phonetic, 100),
    });
    sendJson(response, 200, result);
  } catch (error) {
    sendAiError(response, error, "生成记忆钩子时发生内部错误。");
  }
}

export async function handleOriginExplanationRequest(request, response) {
  try {
    const payload = await readJsonBody(request);
    const word = normalizeText(payload.word, 80);
    if (!word) throw new AiServiceError("缺少单词。", { code: "INVALID_REQUEST_BODY" });
    const chain = Array.isArray(payload.chain)
      ? payload.chain.filter((step) => step && typeof step === "object")
      : [];
    if (!chain.length) {
      throw new AiServiceError("这个单词没有可用的词源链，暂时无法生成词源解释。", {
        code: "MISSING_ETYMOLOGY_CHAIN",
      });
    }
    const result = await generateOriginExplanation({
      config: payload.config,
      word,
      pos: normalizeText(payload.pos, 20),
      definitionCn: normalizeText(payload.definitionCn, 500),
      phonetic: normalizeText(payload.phonetic, 100),
      chain,
    });
    sendJson(response, 200, result);
  } catch (error) {
    sendAiError(response, error, "生成词源解释时发生内部错误。");
  }
}
