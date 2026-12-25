import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const source = readFileSync(new URL('../src/services/quiz-solver.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/^export /gm, '');

function setup(settings, responses = []) {
  const requests = [];
  const context = createContext({
    AbortController, setTimeout, clearTimeout,
    settingsStore: { get: async () => settings },
    console: { group() {}, groupEnd() {}, log() {}, error() {} },
    fetch: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const next = responses.shift();
      if (next) return { ok: (next.status || 200) === 200, status: next.status || 200, json: async () => next.payload };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '{"value":"a","why":"Đúng"}' } }],
        }),
      };
    },
  });
  runInContext(source, context);
  return { context, requests };
}

const settings = {
  llmApiKey: 'test-key',
  llmModel: 'qwen3.8-max',
  quizVisionModel: 'gemini-3.8-flash',
  llmEndpoint: 'https://api.example.test/v1/chat/completions',
};

const question = {
  stem: 'Ảnh này là gì?',
  type: 'single',
  quizName: 'Test',
  options: [{ value: 'a', label: 'A' }],
};

test('quiz có ảnh dùng model dự phòng và payload OpenAI-compatible image_url', async () => {
  const env = setup(settings);
  await env.context.suggestAnswer({
    ...question,
    assets: [{ dataUrl: 'data:image/png;base64,AA==' }],
  });

  assert.equal(env.requests[0].model, 'gemini-3.8-flash');
  assert.deepEqual(env.requests[0].messages[1].content, [
    { type: 'text', text: env.requests[0].messages[1].content[0].text },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } },
  ]);
});

test('quiz không có ảnh vẫn dùng nguyên model chính và text content', async () => {
  const env = setup(settings);
  await env.context.suggestAnswer({ ...question, assets: [] });

  assert.equal(env.requests[0].model, 'qwen3.8-max');
  assert.equal(typeof env.requests[0].messages[1].content, 'string');
});

const answerPayload = (content, extra = {}) => ({
  model: 'served-model',
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(content) } }],
  ...extra,
});

test('quiz no longer forces reasoning off and validates all multi values', async () => {
  const env = setup(settings, [{ payload: answerPayload({ values: ['a', 'b', 'a'], why: 'Hai ý đúng' }) }]);
  const result = await env.context.suggestAnswer({ ...question, type: 'multi',
    options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] });
  assert.deepEqual(Array.from(result.values), ['a', 'b']);
  const body = env.requests[0];
  for (const key of ['reasoning_effort', 'enable_thinking', 'chat_template_kwargs']) assert.equal(key in body, false);
  assert.doesNotMatch(body.messages[0].content, /no_think/);
  assert.match(body.messages[1].content, /CHỌN NHIỀU/);
  assert.equal(result.diagnostics.model, 'served-model');
});

test('token truncation retries once with larger budget, retaining diagnostics', async () => {
  const env = setup(settings, [{ payload: {
    choices: [{ finish_reason: 'length', message: { content: '{"value":"a"' } }],
    usage: { completion_tokens_details: { reasoning_tokens: 8000 } },
  } }]);
  const result = await env.context.suggestAnswer(question);
  assert.equal(env.requests.length, 2);
  assert.equal(env.requests[0].max_tokens, 8192);
  assert.equal(env.requests[1].max_tokens, 16384);
  assert.equal(result.diagnostics.attempts[0].finishReason, 'length');
});

test('persistent reasoning-only output fails explicitly rather than accepting an answer', async () => {
  const empty = { payload: { choices: [{ finish_reason: 'length', message: { content: '' } }],
    usage: { completion_tokens_details: { reasoning_tokens: 8192 } } } };
  const env = setup(settings, [empty, empty]);
  await assert.rejects(env.context.suggestAnswer(question), /content rỗng.*reasoning_tokens=8192/);
  assert.equal(env.requests.length, 2);
});

test('compatibility retry removes only response_format and records fallback', async () => {
  const env = setup(settings, [{ status: 422, payload: {} }]);
  const result = await env.context.suggestAnswer(question);
  assert.equal(env.requests[1].response_format, undefined);
  assert.equal(result.diagnostics.attempts[0].action, 'retry-without-response-format');
});

test('invalid multi values and multiple values for a radio are rejected', async () => {
  for (const [type, values] of [['multi', ['a', 'invalid']], ['single', ['a', 'b']], ['multi', []], ['multi', [1]]]) {
    const env = setup(settings, [{ payload: answerPayload({ values, why: 'test' }) }]);
    await assert.rejects(env.context.suggestAnswer({ ...question, type }));
  }
});

test('image mapping retains option identities, alt text and missing image warnings', async () => {
  const env = setup(settings);
  await env.context.suggestAnswer({ ...question, assets: [
    { optionValue: 'a', alt: 'Công thức A', dataUrl: 'data:image/png;base64,AA==' },
    { optionValue: 'b', alt: 'Công thức B', src: 'https://private.test/b.png' },
  ] });
  const text = env.requests[0].messages[1].content[0].text;
  assert.match(text, /Ảnh đính kèm 1 thuộc lựa chọn value="a"; mô tả: Công thức A/);
  assert.match(text, /Ảnh KHÔNG tải được thuộc lựa chọn value="b"/);
});

test('UNKNOWN has no selected values', async () => {
  const env = setup(settings, [{ payload: answerPayload({ values: ['UNKNOWN'], why: 'Thiếu ảnh' }) }]);
  const result = await env.context.suggestAnswer({ ...question, type: 'multi' });
  assert.equal(result.value, null);
  assert.equal(result.values.length, 0);
});

test('HTTP-200 gateway errors and unfinished tool/refusal responses are never selected', async () => {
  for (const payload of [
    { error: { message: 'Upstream failed' } },
    answerPayload({ value: 'a', why: 'test' }, { choices: [{ finish_reason: 'content_filter', message: { content: '{"value":"a","why":"test"}' } }] }),
  ]) {
    const env = setup(settings, [{ payload }]);
    await assert.rejects(env.context.suggestAnswer(question), /Upstream failed|content_filter/);
    assert.equal(env.requests.length, 1);
  }
});

test('timeout and parent cancellation abort fetch and release timers', async () => {
  for (const parentAbort of [false, true]) {
    const env = setup(settings);
    let fireTimeout;
    let cleared = false;
    env.context.setTimeout = callback => { fireTimeout = callback; return 42; };
    env.context.clearTimeout = id => { assert.equal(id, 42); cleared = true; };
    let started;
    const fetchStarted = new Promise(resolve => { started = resolve; });
    env.context.fetch = async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      started();
    });
    const controller = new AbortController();
    const pending = env.context.suggestAnswer(question, { signal: controller.signal });
    await fetchStarted;
    if (parentAbort) controller.abort(); else fireTimeout();
    await assert.rejects(pending, parentAbort ? /aborted/ : /quá thời gian 120s/);
    assert.equal(cleared, true);
  }
});
