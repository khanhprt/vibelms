import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const source = readFileSync(new URL('../src/content/quiz-extractor.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/export /g, '');

function setup({ response, readerResult = 'data:image/png;base64,AA==' }) {
  const logs = [];
  const context = createContext({
    console: { warn() {} },
    logActivity: (...entry) => logs.push(entry),
    fetch: async () => response,
    FileReader: class {
      readAsDataURL() {
        this.result = readerResult;
        this.onload();
      }
    },
  });
  runInContext(source, context);
  return { context, logs };
}

test('tải ảnh Moodle bằng credentials, chuyển thành data URL và ghi log rõ ràng', async () => {
  const response = {
    ok: true,
    blob: async () => ({ type: 'image/png', size: 1536 }),
  };
  const env = setup({ response });
  const [asset] = await env.context.prepareVisionAssets([
    { src: 'https://lms.example.test/pluginfile.php/42/chart.png', alt: 'Biểu đồ câu hỏi' },
  ]);

  assert.equal(asset.dataUrl, 'data:image/png;base64,AA==');
  assert.deepEqual(env.logs, [
    ['info', 'Đang tải ảnh quiz để gửi Gemini', 'Biểu đồ câu hỏi'],
    ['success', 'Đã chuẩn bị ảnh quiz cho Gemini', 'Biểu đồ câu hỏi · 2 KB · image/png'],
  ]);
});

test('ảnh tải lỗi được giữ nguyên để quiz text vẫn tiếp tục và có log cảnh báo', async () => {
  const env = setup({ response: { ok: false, status: 403 } });
  const [asset] = await env.context.prepareVisionAssets([{ src: 'https://lms.example.test/private.png' }]);

  assert.equal(asset.dataUrl, undefined);
  assert.equal(env.logs[0][0], 'info');
  assert.equal(env.logs[1][0], 'warn');
  assert.match(env.logs[1][1], /Không thể tải ảnh/);
  assert.match(env.logs[1][2], /HTTP 403/);
});

function makeOptionInput({ name, value = '1', checked = false, image = null }) {
  const wrap = {
    textContent: '',
    querySelector: () => null,
    querySelectorAll: () => image ? [image] : [],
  };
  return {
    type: 'checkbox', name, value, checked,
    parentElement: wrap,
    closest: () => wrap,
  };
}

test('checkbox options with duplicate raw values get stable identities and preserve selection state', () => {
  const env = setup({ response: { ok: true } });
  const inputs = [
    makeOptionInput({ name: 'q1_answer[0]', checked: true }),
    makeOptionInput({ name: 'q1_answer[1]' }),
    makeOptionInput({ name: 'q1_answer[2]', checked: true }),
  ];
  const node = { querySelectorAll: () => inputs };
  const options = env.context.readOptions(node);
  assert.deepEqual(JSON.parse(JSON.stringify(options.map((option) => option.value))), [
    'q1_answer[0]', 'q1_answer[1]', 'q1_answer[2]',
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(options.map((option) => option.selected))), [true, false, true]);
  assert.deepEqual(JSON.parse(JSON.stringify(options.map((option) => option.domValue))), ['1', '1', '1']);
});

test('option images are associated with their option identity and keep alt text', () => {
  const env = setup({ response: { ok: true } });
  const images = [
    { src: 'data:image/png;base64,one', currentSrc: '', alt: 'Option A' },
    { src: 'data:image/png;base64,two', currentSrc: '', alt: 'Option B' },
  ];
  const inputs = [makeOptionInput({ name: 'q2_answer[0]', image: images[0] }),
    makeOptionInput({ name: 'q2_answer[1]', image: images[1] })];
  const qtext = { querySelectorAll: () => [] };
  const node = {
    querySelector: (selector) => selector === '.qtext' ? qtext : null,
    querySelectorAll: () => inputs,
  };
  const options = env.context.readOptions(node);
  const assets = env.context.readAssets(node, options);
  assert.deepEqual(JSON.parse(JSON.stringify(assets.map(({ src, alt, optionValue }) => ({ src, alt, optionValue })))), [
    { src: images[0].src, alt: 'Option A', optionValue: 'q2_answer[0]' },
    { src: images[1].src, alt: 'Option B', optionValue: 'q2_answer[1]' },
  ]);
});

test('multi-checkbox clicking clears undesired choices, avoids correct clicks, and verifies state', async () => {
  const clickCount = [];
  const env = setup({ response: { ok: true } });
  env.context.clickWithDelay = async (input) => {
    clickCount.push(input.name);
    input.checked = !input.checked;
    return true;
  };
  const inputs = [
    makeOptionInput({ name: 'q3_answer[0]', checked: true }),
    makeOptionInput({ name: 'q3_answer[1]', checked: true }),
    makeOptionInput({ name: 'q3_answer[2]', checked: false }),
  ];
  const questionNode = {
    querySelectorAll: () => inputs,
    closest: () => null,
  };
  inputs.forEach((input) => { input.closest = () => questionNode; });
  env.context.document = { querySelectorAll: () => inputs };
  const question = {
    name: 'q3_answer[0]',
    options: inputs.map((input) => ({ value: input.name })),
  };
  assert.equal(await env.context.clickQuestionOptionByValue(question, ['q3_answer[1]', 'q3_answer[2]']), true);
  assert.deepEqual(clickCount, ['q3_answer[0]', 'q3_answer[2]']);
  assert.deepEqual(inputs.map((input) => input.checked), [false, true, true]);
});
