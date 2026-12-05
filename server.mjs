import { createServer } from "node:http";
import { readFile, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));
const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const TOPICS = new Set(["delivery", "pricing", "other"]);
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function classifyWithDeadline(text, classifyText, timers) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      reject(new Error("Model deadline exceeded"));
      controller.abort();
    }, MODEL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([classifyText(text, { signal: controller.signal }), deadline]);
  } finally {
    timers.clearTimeout(timer);
  }
}

async function handleTriage(request, response, classifyText, timers) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      response.setHeader("Connection", "close");
      return json(response, 413, { status: "payload_too_large" });
    }
    chunks.push(chunk);
  }

  let text;
  try {
    text = JSON.parse(utf8.decode(Buffer.concat(chunks, size)))?.text;
  } catch {
    return json(response, 400, { status: "invalid_input" });
  }
  if (typeof text !== "string" || !text.trim()) {
    return json(response, 400, { status: "invalid_input" });
  }

  let result;
  try {
    const raw = await classifyWithDeadline(text.trim(), classifyText, timers);
    result = JSON.parse(raw);
  } catch {
    return json(response, 200, MANUAL_REVIEW);
  }

  if (!TOPICS.has(result?.topic) || typeof result.draft !== "string" || !result.draft.trim()) {
    return json(response, 200, MANUAL_REVIEW);
  }
  return json(response, 200, { status: "ready", topic: result.topic, draft: result.draft.trim() });
}

export function createTriageServer({ classifyText = classify, timers = globalThis } = {}) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response, classifyText, timers);
    } catch {
      json(response, 500, { status: "server_error" });
    }
  });
}

const entryPath = process.argv[1] && await realpath(process.argv[1]).catch(() => null);
if (entryPath && entryPath === await realpath(fileURLToPath(import.meta.url))) {
  createTriageServer().listen(Number(process.env.PORT || 3000), "127.0.0.1");
}
