import { MESSAGE } from '../shared/constants.js';
import { generateDiscussionDraft, generateForumReply } from '../services/llm-client.js';
import { suggestAnswer } from '../services/quiz-solver.js';
import { handleRunLogMessage } from '../services/run-log.js';
import { settingsStore } from '../shared/settings-store.js';

const activeRequests = new Set();
const PTTC1_PLUGINFILE_PREFIX = 'https://lms.pttc1.edu.vn/pluginfile.php/';
const MAX_QUIZ_IMAGE_BYTES = 5 * 1024 * 1024;
const DEBUG_LOG_KEY = 'vernalDebugLog';
const MAX_DEBUG_LOG_LINES = 2000;
let debugLogQueue = Promise.resolve();

function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  return btoa(binary);
}

// Content-script fetch có thể bị CSP của Moodle chặn; service worker dùng quyền
// host của extension. Chỉ cho phép ảnh pluginfile PTTC1 để message này không trở
// thành proxy tải URL tùy ý.
async function fetchQuizImage(url) {
  if (typeof url !== 'string' || !url.startsWith(PTTC1_PLUGINFILE_PREFIX))
    return { ok: false, error: 'URL ảnh quiz không hợp lệ.' };
  try {
    const response = await fetch(url, { credentials: 'include', cache: 'no-store' });
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    const blob = await response.blob();
    if (!blob.type.startsWith('image/')) return { ok: false, error: 'Máy chủ không trả về ảnh.' };
    if (blob.size > MAX_QUIZ_IMAGE_BYTES) return { ok: false, error: 'Ảnh lớn hơn 5 MB.' };
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { ok: true, dataUrl: `data:${blob.type};base64,${bytesToBase64(bytes)}` };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function appendDebugLog(entry) {
  const safe = {
    ts: Number(entry?.ts) || Date.now(),
    level: String(entry?.level || 'info').slice(0, 16),
    message: String(entry?.message || '').slice(0, 1000),
    detail: String(entry?.detail || '').slice(0, 4000),
    url: String(entry?.url || '').slice(0, 2000),
  };
  const stored = await browser.storage.local.get(DEBUG_LOG_KEY);
  const lines = Array.isArray(stored[DEBUG_LOG_KEY]) ? stored[DEBUG_LOG_KEY] : [];
  lines.push(safe);
  await browser.storage.local.set({ [DEBUG_LOG_KEY]: lines.slice(-MAX_DEBUG_LOG_LINES) });
  return { ok: true, count: Math.min(lines.length, MAX_DEBUG_LOG_LINES) };
}

// Background vẫn sống khi popup/content đã đóng, nên đây là chốt chặn cuối cùng.
// Tắt công tắc phải hủy cả request LLM/API đang bay, không chỉ ngăn request mới.
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || changes.extensionEnabled?.newValue !== false) return;
  for (const controller of activeRequests) controller.abort();
});

async function runWhenEnabled(work) {
  const settings = await settingsStore.get();
  if (settings.extensionEnabled === false) {
    throw new Error('Vernal đang tắt. Bật công tắc nguồn để dùng tính năng này.');
  }
  const controller = new AbortController();
  activeRequests.add(controller);
  try {
    const result = await work(controller.signal);
    if (controller.signal.aborted || (await settingsStore.get()).extensionEnabled === false) {
      throw new Error('Vernal đang tắt. Bật công tắc nguồn để dùng tính năng này.');
    }
    return result;
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error('Vernal đang tắt. Bật công tắc nguồn để dùng tính năng này.');
    throw error;
  } finally {
    activeRequests.delete(controller);
  }
}

export async function handleMessage(message) {
  const logResult = handleRunLogMessage(message);
  if (logResult) return logResult;
  if (message?.type === MESSAGE.FETCH_QUIZ_IMAGE) return fetchQuizImage(message.url);
  if (message?.type === MESSAGE.DEBUG_LOG_APPEND) {
    const result = debugLogQueue.then(() => appendDebugLog(message.entry));
    debugLogQueue = result.catch(() => {});
    return result;
  }
  if (message?.type === MESSAGE.GENERATE_DISCUSSION) {
    return runWhenEnabled((signal) => generateDiscussionDraft(message.payload, { signal }));
  }
  if (message?.type === MESSAGE.GENERATE_FORUM_REPLY) {
    return runWhenEnabled((signal) => generateForumReply(message.payload, { signal }));
  }
  if (message?.type === MESSAGE.SUGGEST_QUIZ_ANSWER) {
    return runWhenEnabled((signal) => suggestAnswer(message.payload, { signal }));
  }
  return undefined;
}
