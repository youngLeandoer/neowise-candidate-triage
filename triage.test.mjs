import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, describe, test } from "node:test";
import { createTriageServer } from "./server.mjs";

const manualReview = { status: "manual_review", topic: null, draft: null };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/api/triage`;
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function post(endpoint, body, options = {}) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    ...options,
  });
  return { status: response.status, body: await response.json() };
}

describe("POST /api/triage", () => {
  const server = createTriageServer();
  let endpoint;

  before(async () => { endpoint = await listen(server); });
  after(() => close(server));

  for (const [name, body] of [
    ["пустое поле", '{"text":""}'],
    ["пробельное поле", JSON.stringify({ text: " \n\t " })],
    ["пропущенное поле", "{}"],
    ["числовое поле", '{"text":42}'],
    ["пустое тело", ""],
    ["JSON null", "null"],
    ["битый JSON", "{"],
    ["повреждённый UTF-8", Buffer.from([0x7b, 0x22, 0x74, 0x65, 0x78, 0x74, 0x22, 0x3a, 0x22, 0xc3, 0x22, 0x7d])],
  ]) {
    test(`возвращает 400: ${name}`, async () => {
      assert.deepEqual(await post(endpoint, body), { status: 400, body: { status: "invalid_input" } });
    });
  }

  test("принимает тело ровно 64 КиБ", async () => {
    const remaining = 64 * 1024 - Buffer.byteLength(JSON.stringify({ text: "" }));
    const text = "я".repeat(Math.floor(remaining / 2)) + "a".repeat(remaining % 2);
    const body = JSON.stringify({ text });
    assert.equal(Buffer.byteLength(body), 64 * 1024);
    const response = await post(endpoint, body);
    assert.equal(response.status, 200);
    assert.equal(response.body.status, "ready");
  });

  test("возвращает 413 для потокового тела свыше 64 КиБ без Content-Length", async () => {
    async function* body() {
      yield '{"text":"';
      yield "я".repeat(32 * 1024);
      yield '"}';
    }

    assert.deepEqual(await post(endpoint, body(), { duplex: "half" }), {
      status: 413,
      body: { status: "payload_too_large" },
    });
  });

  test("возвращает тему и черновик для валидной заявки", async () => {
    const response = await post(endpoint, JSON.stringify({ text: " Подскажите сроки доставки " }));
    assert.deepEqual(response, {
      status: 200,
      body: {
        status: "ready",
        topic: "delivery",
        draft: "Спасибо за обращение. Уточним детали заявки.",
      },
    });
  });

  for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    test(`возвращает ручной разбор при ${marker}`, async () => {
      const response = await post(endpoint, JSON.stringify({ text: marker }), {
        signal: AbortSignal.timeout(1000),
      });
      assert.deepEqual(response, { status: 200, body: manualReview });
    });
  }
});

test("дедлайн 300 мс возвращает ручной разбор, даже если модель игнорирует отмену", async (t) => {
  let fireTimer;
  let delayMs;
  let clearedTimer;
  let providerStarted;
  let finishProvider;
  const providerSignal = new Promise((resolve) => { providerStarted = resolve; });
  const providerResult = new Promise((resolve) => { finishProvider = resolve; });
  const timer = Symbol("таймер модели");
  const server = createTriageServer({
    classifyText(_text, { signal }) {
      providerStarted(signal);
      return providerResult;
    },
    timers: {
      setTimeout(callback, ms) {
        fireTimer = callback;
        delayMs = ms;
        return timer;
      },
      clearTimeout(handle) {
        clearedTimer = handle;
      },
    },
  });
  const endpoint = await listen(server);
  t.after(() => close(server));

  const response = post(endpoint, '{"text":"Доставка"}', {
    signal: AbortSignal.timeout(1000),
  });
  try {
    const signal = await Promise.race([
      providerSignal,
      response.then(() => assert.fail("API ответил до вызова модели")),
    ]);
    assert.equal(delayMs, 300);
    assert.equal(signal.aborted, false);
    assert.equal(clearedTimer, undefined);
    fireTimer();
    assert.deepEqual(await response, { status: 200, body: manualReview });
    assert.equal(signal.aborted, true);
    assert.equal(clearedTimer, timer);
  } finally {
    finishProvider('{"topic":"delivery","draft":"Поздний ответ"}');
    await response.catch(() => {});
  }
});
