"use strict";

const http = require("node:http");
const cloudbase = require("@cloudbase/node-sdk");
const { createCloudBaseAdapter } = require("./adapter.js");
const { createHandler } = require("./handler.js");

const MAX_BODY_BYTES = 1_000_000;
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const app = cloudbase.init({ env: cloudbase.SYMBOL_CURRENT_ENV });
const handler = createHandler({ db: createCloudBaseAdapter(app.rdb()) });

function sendDirect(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
  });
  response.end(body);
}

async function handle(request, response) {
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of request) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        sendDirect(response, 413, {
          error: { code: "PAYLOAD_TOO_LARGE", message: "请求内容过大。" },
        });
        return;
      }
      chunks.push(chunk);
    }
    const url = new URL(request.url || "/", "http://localhost");
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      headers[key] = Array.isArray(value) ? value.join(", ") : value || "";
    }
    const result = await handler({
      httpMethod: request.method || "GET",
      path: url.pathname,
      headers,
      queryStringParameters: Object.fromEntries(url.searchParams.entries()),
      body: total > 0 ? Buffer.concat(chunks).toString("utf8") : null,
      isBase64Encoded: false,
    });
    response.writeHead(result.statusCode, result.headers);
    if (request.method === "HEAD") response.end();
    else response.end(result.body);
  } catch (error) {
    console.error("[wangquan-api] request failed", error?.code || error?.name || "UNKNOWN");
    if (!response.headersSent) {
      sendDirect(response, 500, {
        error: { code: "INTERNAL_ERROR", message: "服务器暂时不可用，请稍后重试。" },
      });
    } else {
      response.end();
    }
  }
}

const server = http.createServer(handle);
server.listen(9000, "0.0.0.0", () => {
  console.log("[wangquan-api] listening on 9000");
});
