// Entry point for the packaged Windows executable.  Node's SEA runtime provides
// the node binary, while the generated executable embeds the app files and
// word lists as read-only assets.  End users only double-click the exe.

import { spawn } from "node:child_process";
import * as sea from "node:sea";

import { startServer } from "./serve.mjs";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 4173;
const args = process.argv.slice(2);

function optionValue(prefix) {
  const found = args.find((argument) => argument.startsWith(prefix));
  return found ? found.slice(prefix.length) : "";
}

function openInBrowser(url) {
  let command;
  let commandArgs;
  if (process.platform === "win32") {
    command = "cmd.exe";
    commandArgs = ["/d", "/c", "start", "", url];
  } else if (process.platform === "darwin") {
    command = "open";
    commandArgs = [url];
  } else {
    command = "xdg-open";
    commandArgs = [url];
  }
  try {
    const opener = spawn(command, commandArgs, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    opener.on("error", () => {
      console.error(`浏览器未能自动打开，请手动访问：${url}`);
    });
    opener.unref();
  } catch {
    console.error(`浏览器未能自动打开，请手动访问：${url}`);
  }
}

function loadEmbeddedAssets() {
  if (typeof sea.getAsset !== "function") {
    throw new Error("当前运行环境不支持内置资源读取。");
  }
  const index = JSON.parse(
    Buffer.from(sea.getAsset("asset-index.json")).toString("utf8"),
  );
  const assets = new Map();
  for (const relativePath of index) {
    const raw = sea.getAsset(`app/${relativePath}`);
    if (!raw) throw new Error(`打包资源缺失：${relativePath}`);
    assets.set(relativePath, Buffer.from(raw));
  }
  return assets;
}

async function main() {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("词源单文件版：双击即可启动，并在默认浏览器中打开。");
    console.log("可选参数：--port=4174  --no-open");
    return;
  }
  const portRaw = optionValue("--port=") || process.env.PORT || DEFAULT_PORT;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口无效：${portRaw}`);
  }
  const shouldOpen = !args.includes("--no-open");
  const url = `http://${HOST}:${port}`;
  const assets = loadEmbeddedAssets();
  let running;
  try {
    running = await startServer({ port, host: HOST, assets });
  } catch (error) {
    if (error?.code !== "EADDRINUSE") throw error;
    let alreadyRunning = false;
    try {
      const probe = await fetch(`${url}/`, { signal: AbortSignal.timeout(1600) });
      alreadyRunning =
        probe.ok && probe.headers.get("x-word-origin-app") === "word-origin";
    } catch {
      alreadyRunning = false;
    }
    if (alreadyRunning) {
      console.log(`词源已经在运行：${url}`);
      if (shouldOpen) openInBrowser(url);
      return;
    }
    throw new Error(
      `端口 ${port} 已被其他程序占用。关闭占用该端口的程序后重新打开此文件。`,
    );
  }

  console.log(`词源本地应用已启动：${running.url}`);
  if (shouldOpen) {
    console.log("正在用默认浏览器打开；如果浏览器没有自动打开，请手动访问上面的地址。");
    openInBrowser(running.url);
  } else {
    console.log(`请在浏览器中打开：${running.url}`);
  }
  console.log("学习数据保存在浏览器中；保持此窗口打开即可继续使用，关闭窗口即停止词源。");

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function holdConsoleForUser() {
  if (args.includes("--no-open") || !process.stdin.isTTY) return;
  console.error("按回车键关闭此窗口…");
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.once("data", resolve));
}

main().catch(async (error) => {
  console.error(error?.message || error);
  await holdConsoleForUser();
  process.exitCode = 1;
});
