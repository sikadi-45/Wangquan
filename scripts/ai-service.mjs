// Node-only HTTP bridge for the desktop local server and CloudBase backend.
// The pure generators live in ../app/ai-core.js so the browser can use the
// exact same prompts and validation for direct CORS calls to AI providers.
import {
  AiServiceError,
  MEMORY_HOOK_SYSTEM_PROMPT,
  ORIGIN_EXPLANATION_SYSTEM_PROMPT,
  normalizeText,
  resolveChatEndpoint,
  buildMemoryHookMessages,
  buildOriginExplanationMessages,
  extractJsonObject,
  sanitizeMemoryHookPayload,
  sanitizeOriginExplanationPayload,
  generateMemoryHook,
  generateOriginExplanation,
} from "../app/ai-core.js";

export {
  AiServiceError,
  MEMORY_HOOK_SYSTEM_PROMPT,
  ORIGIN_EXPLANATION_SYSTEM_PROMPT,
  normalizeText,
  resolveChatEndpoint,
  buildMemoryHookMessages,
  buildOriginExplanationMessages,
  extractJsonObject,
  sanitizeMemoryHookPayload,
  sanitizeOriginExplanationPayload,
  generateMemoryHook,
  generateOriginExplanation,
};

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
