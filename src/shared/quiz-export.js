import { QUIZ_DUMP_KEY } from './constants.js';

export async function readQuizDump() {
  const { [QUIZ_DUMP_KEY]: dump } = await browser.storage.local.get(QUIZ_DUMP_KEY);
  return dump && Array.isArray(dump.questions) ? dump : null;
}

export async function clearQuizDump() {
  await browser.storage.local.remove(QUIZ_DUMP_KEY);
}
