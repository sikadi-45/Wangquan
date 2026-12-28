#!/usr/bin/env node
// Minimal dependency-free local server for the app.
// The product itself is plain HTML/CSS/ES modules; this static server plus the
// same-origin AI bridge exist because browsers restrict WASM/fetch on file://.

import http from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as sea from "node:sea";
import {
  handleMemoryHookRequest,
  handleOriginExplanationRequest,
  sendJson,
} from "./ai-service.mjs";

const HERE =
  typeof __dirname === "string"
    ? __dirname
    : (() => {
        try {
          return path.dirname(fileURLToPath(import.meta.url));
        } catch {
          return process.cwd();
        }
      })();
export const DEFAULT_ROOT = path.resolve(HERE, "..", "app");
const AI_ROUTES = new Map([
  ["/api/ai/memory-hook", handleMemoryHookRequest],
  ["/api/ai/origin-explanation", handleOriginExplanationRequest],
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
  ".gz": "application/gzip",
  ".sqlite": "application/vnd.sqlite3",
  ".db": "application/vnd.sqlite3",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

function sendText(response, status, message) {
  const body = Buffer.from(message, "utf8");
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function resolveRequestPath(root, requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, "http://localhost").pathname);
  } catch {
    return null;
  }
  // Treat the app directory as the document root.
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const absolute = path.resolve(root, relative);
  const rootWithSeparator = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  if (absolute !== root && !absolute.startsWith(rootWithSeparator)) return null;
  return absolute;
}

function resolveAssetKey(requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, "http://localhost").pathname);
  } catch {
    return null;
  }
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (!relative || relative.includes("\\") || relative.includes("\0")) return null;
  const normalized = path.posix.normalize(relative);
  if (!normalized || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

export function createStaticServer({ root = DEFAULT_ROOT, assets = null } = {}) {
  const resolvedRoot = path.resolve(root);
  return http.createServer(async (request, response) => {
    response.setHeader("X-Word-Origin-App", "word-origin");
    let requestPath = "";
    try {
      requestPath = new URL(request.url || "/", "http://localhost").pathname;
    } catch {
      sendText(response, 400, "Bad Request");
      return;
    }
    const aiHandler = AI_ROUTES.get(requestPath);
    if (aiHandler) {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        sendJson(response, 405, {
          error: { code: "METHOD_NOT_ALLOWED", message: "此接口只接受 POST 请求。" },
        });
        return;
      }
      await aiHandler(request, response);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD");
      sendText(response, 405, "Method Not Allowed");
      return;
    }
    if (assets) {
      const assetKey = resolveAssetKey(request.url || "/");
      const body =
        assetKey === null ? null : assets instanceof Map ? assets.get(assetKey) : assets[assetKey];
      if (assetKey === null) {
        sendText(response, 400, "Bad Request");
        return;
      }
      if (body === undefined || body === null) {
        sendText(response, 404, "Not Found");
        return;
      }
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      const contentType = MIME[path.extname(assetKey).toLowerCase()] || "application/octet-stream";
      response.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": buffer.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (request.method === "HEAD") response.end();
      else response.end(buffer);
      return;
    }
    const filePath = resolveRequestPath(resolvedRoot, request.url || "/");
    if (!filePath) {
      sendText(response, 400, "Bad Request");
      return;
    }
    try {
      let info = await stat(filePath);
      let finalPath = filePath;
      if (info.isDirectory()) {
        finalPath = path.join(filePath, "index.html");
        info = await stat(finalPath);
      }
      if (!info.isFile()) {
        sendText(response, 404, "Not Found");
        return;
      }
      const contentType = MIME[path.extname(finalPath).toLowerCase()] || "application/octet-stream";
      response.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": info.size,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      const stream = createReadStream(finalPath);
      stream.on("error", (error) => {
        console.error("[serve] read error", error);
        response.destroy(error);
      });
      stream.pipe(response);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        sendText(response, 404, "Not Found");
      } else {
        console.error("[serve] request error", error);
        sendText(response, 500, "Internal Server Error");
      }
    }
  });
}

export async function startServer({
  port = 4173,
  host = "127.0.0.1",
  root = DEFAULT_ROOT,
  assets = null,
} = {}) {
  const server = createStaticServer({ root, assets });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    server,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

const isDirectRun =
  !sea.isSea() &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

async function runCli() {
  const portArg = process.argv.find((argument) => argument.startsWith("--port="));
  const port = Number(portArg?.split("=")[1] || process.env.PORT || 4173);
  const host = process.env.HOST || "127.0.0.1";
  try {
    const running = await startServer({ port, host });
    console.log(`忘荃本地应用已启动：${running.url}`);
    console.log("按 Ctrl+C 停止本地服务。");
    const shutdown = async () => {
      await running.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  } catch (error) {
    if (error?.code === "EADDRINUSE") {
      console.error(`端口 ${port} 已被占用。可换一个端口：npm start -- --port=4174`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  }
}

if (isDirectRun) void runCli();
