import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { createTriageServer } from "./server.mjs";

const server = createTriageServer();
const manualReview = { status: "manual_review", topic: null, draft: null };
let endpoint;

before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  endpoint = `http://127.0.0.1:${server.address().port}/api/triage`;
});

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

async function post(body, signal) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal,
  });
  return { status: response.status, body: await response.json() };
}

for (const [name, body] of [
  ["пустое поле", '{"text":""}'],
  ["пробельное поле", JSON.stringify({ text: " \n\t " })],
  ["пропущенное поле", "{}"],
  ["числовое поле", '{"text":42}'],
  ["пустое тело", ""],
  ["JSON null", "null"],
  ["битый JSON", "{"],
]) {
  test(`возвращает 400: ${name}`, async () => {
    assert.deepEqual(await post(body), { status: 400, body: { status: "invalid_input" } });
  });
}

test("возвращает тему и черновик для валидной заявки", async () => {
  const response = await post(JSON.stringify({ text: " Подскажите сроки доставки " }));
  assert.deepEqual(response, {
    status: 200,
    body: {
      status: "ready",
      topic: "delivery",
      draft: "Спасибо за обращение. Уточним детали заявки.",
    },
  });
});

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`возвращает ручной разбор при ${marker}`, async () => {
    const response = await post(JSON.stringify({ text: marker }));
    assert.deepEqual(response, { status: 200, body: manualReview });
  });
}

test("возвращает ручной разбор, пока имитатор ещё ждал бы ответа", async () => {
  // Имитатор отвечает через 1200 мс, API ограничивает ожидание 300 мс.
  const response = await post(JSON.stringify({ text: "[timeout]" }), AbortSignal.timeout(1000));
  assert.deepEqual(response, { status: 200, body: manualReview });
});
