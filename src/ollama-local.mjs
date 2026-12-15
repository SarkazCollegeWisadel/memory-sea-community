import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const origin = "http://127.0.0.1:11434";

function startDaemon() {
  const installed =
    process.platform === "win32" &&
    process.env.LOCALAPPDATA &&
    path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe");
  const ollama = installed && existsSync(installed) ? installed : "ollama";
  const windows = process.platform === "win32";
  // Detach the supervisor. Its own child can then use CREATE_NO_WINDOW
  // without being terminated when the original embedding client exits.
  const args = windows
    ? [fileURLToPath(new URL("./ollama-serve.mjs", import.meta.url)), ollama]
    : ["serve"];
  const env = { ...process.env, OLLAMA_HOST: "127.0.0.1:11434" };
  for (const k of Object.keys(env))
    if (/token|password|api[_-]?key|secret|credential|^MEMORY_SEA_/i.test(k)) delete env[k];
  return spawn(windows ? process.execPath : ollama, args, {
    env,
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
}

async function waitForDaemon() {
  const child = startDaemon();
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });
  child.unref();
  const deadline = Date.now() + 30_000;
  do {
    if (spawnError) throw spawnError;
    try {
      const response = await fetch(origin + "/api/ps", {
        redirect: "error",
        signal: AbortSignal.timeout(1200),
      });
      if (response.ok && Array.isArray((await response.json()).models)) return;
    } catch {
      /* The listener may still be starting. */
    }
    await delay(120);
  } while (Date.now() < deadline);
  throw new Error("embedding_model_unavailable");
}

export function createOllamaFetch(start = waitForDaemon) {
  let starting;
  return async (url, options, allowStart = true) => {
    try {
      return await fetch(url, options);
    } catch (error) {
      if (
        !allowStart ||
        error.cause?.code !== "ECONNREFUSED" ||
        new URL(url).origin !== origin
      )
        throw error;
      options?.signal?.throwIfAborted();
      starting ??= start().finally(() => {
        starting = undefined;
      });
      await starting;
      options?.signal?.throwIfAborted();
      return fetch(url, options);
    }
  };
}

export const fetchOllama = createOllamaFetch();
