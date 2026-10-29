import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const constants = readFileSync(new URL('../src/shared/constants.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');
const storeSource = readFileSync(new URL('../src/shared/settings-store.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?\n/gm, '')
  .replace(/^export /gm, '');

function setup(initial) {
  const store = { ...initial };
  const writes = [];
  const context = createContext({
    browser: {
      storage: {
        local: {
          get: async () => ({ ...store }),
          set: async (values) => {
            writes.push({ ...values });
            Object.assign(store, values);
          },
        },
      },
    },
  });
  runInContext(constants, context);
  // `const` bị scope tĩnh trong vm script nên phải phơi ra global để test gọi được.
  runInContext(`${storeSource}\nglobalThis.__settingsStore = settingsStore;`, context);
  return { get: context.__settingsStore.get, patch: context.__settingsStore.patch, store, writes };
}

// Người dùng đã chọn model vision và nhịp bấm riêng, không phải giá trị mặc định.
const tuned = {
  assistEnabled: false,
  extensionEnabled: true,
  allowedDomains: [],
  llmApiKey: 'secret-key',
  llmModel: 'my-model',
  quizVisionModel: 'my-carefully-chosen-vision-model',
  showActivityLog: true,
  autoResumeCourse: true,
  autoNextLesson: true,
  forumHelperEnabled: true,
  nextLessonDelaySeconds: 9,
  clickDelaySeconds: 4,
  autoPlayVideo: false,
  autoStartQuiz: false,
  quizExportEnabled: false,
  settingsVersion: 4,
};

test('nâng cấp không đè lên lựa chọn của người dùng', async () => {
  const env = setup(tuned);
  const settings = await env.get();

  assert.equal(settings.quizVisionModel, 'my-carefully-chosen-vision-model');
  assert.equal(settings.nextLessonDelaySeconds, 9);
  assert.equal(settings.clickDelaySeconds, 4);
  assert.equal(settings.autoStartQuiz, false);
  assert.equal(settings.settingsVersion, 5);
});

test('nâng cấp chỉ ghi những khoá thực sự đổi, không ghi đè khoá lạ', async () => {
  const env = setup(tuned);
  await env.get();

  // `get()` đã merge DEFAULT_SETTINGS trước khi nâng cấp; chỉ khoá thực sự khác
  // mới được ghi. `llmApiKey` và `llmModel` phải giữ nguyên và không bị ghi lại.
  const written = Object.assign({}, ...env.writes);
  assert.deepEqual(Object.keys(written).sort(), ['settingsVersion']);
  assert.equal(written.settingsVersion, 5);
  assert.equal(env.store.llmApiKey, 'secret-key');
  assert.equal(env.store.llmModel, 'my-model');
});

test('bản cài mới vẫn nhận đủ giá trị mặc định', async () => {
  const env = setup({ settingsVersion: 5 });
  const settings = await env.get();

  assert.equal(settings.extensionEnabled, true);
  assert.equal(settings.quizVisionModel, 'gemini-3.8-flash');
  assert.equal(env.writes.length, 0, 'đã ở phiên bản mới nhất thì không được ghi storage');
});

test('patch sau khi nâng cấp không bị nâng cấp kế tiếp đè lại', async () => {
  const env = setup({ ...tuned, settingsVersion: 5 });
  await env.patch({ quizVisionModel: 'user-picked-later' });
  const before = env.writes.length;
  const settings = await env.get();

  assert.equal(settings.quizVisionModel, 'user-picked-later');
  assert.equal(env.writes.length, before, 'get() ở phiên bản mới nhất không được ghi storage');
});