import { QUIZ_DUMP_KEY } from '../shared/constants.js';
import { settingsStore } from '../shared/settings-store.js';
import { MESSAGE } from '../shared/constants.js';
import { clickWithDelay } from '../shared/delays.js';
import { readQuizDump } from '../shared/quiz-export.js';
import { recordLessonFailure } from '../shared/run-log.js';
import { logActivity } from './activity-log.js';

const RESCAN_DEBOUNCE_MS = 400;

// Chỉ ghi nhật ký khi số câu trích xuất đổi, tránh spam log mỗi lần quét lại DOM.
let lastExtractSignature = null;

const clean = (value) => (value || '').replace(/\s+/g, ' ').trim();

function readQuizMeta() {
  const params = new URLSearchParams(location.search);
  const crumbs = [
    ...document.querySelectorAll('.breadcrumb-item, [aria-label="breadcrumb"] li'),
  ]
    .map((item) => clean(item.textContent))
    .filter(Boolean);
  const quizId = Number(params.get('id')) || Number(params.get('cmid')) || null;
  const attemptId = Number(params.get('attempt')) || null;
  return {
    quizId,
    attemptId,
    quizName: crumbs.at(-1) || clean(document.title) || 'Quiz',
    courseId: Number(params.get('courseid')) || null,
  };
}

// Tên input của Moodle là q<questionid>_<số>, hoặc q<id>:<slot>_answer khi câu hỏi được
// lặp lại trong cùng quiz — phần :<slot> là số thứ tự hiển thị trên trang.
function readQuestionName(node) {
  const input = node.querySelector('.answer input');

  const name = input?.name || node.id || '';

  const match = name.match(/^q(\d+)(?::(\d+))?/);

  return {
    name,
    inputId: input?.id || null,

    questionId: match
      ? Number(match[1])
      : null,

    slot: match?.[2]
      ? Number(match[2])
      : null,
  };
}

function readQuestionNumber(node) {
  const qno = clean(node.querySelector('.info .qno, .qno')?.textContent);
  return qno || null;
}

// Moodle dùng chung class "multichoice" cho cả một lựa chọn lẫn nhiều lựa chọn,
// nên loại thật sự phải đọc từ thẻ input chứ không dựa vào class.
function readQuestionType(node) {
  const classes = node.className || '';
  if (/truefalse/.test(classes)) return 'truefalse';
  if (/shortanswer/.test(classes)) return 'shortanswer';
  if (/essay/.test(classes)) return 'essay';
  if (/numerical/.test(classes)) return 'numerical';
  if (node.querySelector('.answer input[type="checkbox"]')) return 'multi';
  if (node.querySelector('.answer input[type="radio"]')) return 'single';
  return 'unknown';
}

function readOptionText(input) {
  const wrap = input.closest('.option, .r0, .answer > div') || input.parentElement;
  if (input.id) {
    const byFor = [...(wrap?.querySelectorAll('label[for]') || [])]
      .find((label) => label.htmlFor === input.id || label.getAttribute('for') === input.id);
    if (byFor) return clean(byFor.textContent);
  }
  const label = wrap?.querySelector('label');
  return clean(label ? label.textContent : wrap?.textContent);
}

function readOptions(node) {
  const inputs = [...node.querySelectorAll(
    '.answer input[type="radio"], .answer input[type="checkbox"]',
  )];
  const seenValues = new Map();
  return inputs.map((input) => {
    // Moodle checkbox inputs frequently all have value="1". Use the input name
    // (and only add an index when necessary) so every option is addressable.
    const rawValue = input.value || '';
    const baseValue = input.type === 'checkbox' && input.name
      ? input.name
      : rawValue;
    const duplicate = seenValues.get(baseValue) || 0;
    seenValues.set(baseValue, duplicate + 1);
    const value = duplicate ? `${baseValue}:${duplicate}` : baseValue;
    const wrap = input.closest('.option, .r0, .answer > div') || input.parentElement;
    return {
      value,
      domValue: rawValue,
      inputName: input.name || '',
      label: readOptionText(input),
      displayLabel: clean(wrap?.querySelector('.answernumber')?.textContent),
      selected: input.checked,
    };
  });
}

function imageAssets(container, optionValue = null) {
  return [...(container?.querySelectorAll('img') || [])]
    .map((img) => ({
      src: img.currentSrc || img.src || '',
      alt: clean(img.alt),
      ...(optionValue === null ? {} : { optionValue }),
      element: img,
    }))
    .filter((asset) => asset.src);
}

// Images can be in the question stem or inside an answer option. Preserve the
// latter's stable option identity for vision-capable solvers.
function readAssets(node, options = readOptions(node)) {
  const assets = imageAssets(node.querySelector('.qtext'));
  const inputs = [...node.querySelectorAll(
    '.answer input[type="radio"], .answer input[type="checkbox"]',
  )];
  inputs.forEach((input, index) => {
    const option = options[index];
    const wrap = input.closest('.option, .r0, .answer > div') || input.parentElement;
    assets.push(...imageAssets(wrap, option?.value));
  });
  return assets;
}

// URL ảnh Moodle thường cần phiên đăng nhập hiện tại. Đọc bytes ngay trong content
// script rồi gửi data URL cho background, thay vì bắt gateway phải truy cập LMS.
// Không để một ảnh lỗi làm hỏng cả câu hỏi text-only.
async function toImageDataUrl(asset) {
  const cleanAsset = (dataUrl) => ({ src: asset.src, alt: asset.alt, ...(dataUrl ? { dataUrl } : {}) });
  const detail = asset.alt || (/^data:/i.test(asset.src) ? 'Ảnh nhúng trong trang' : asset.src);
  if (/^data:image\//i.test(asset.src)) {
    logActivity('success', 'Đã chuẩn bị ảnh quiz cho Gemini', detail);
    return cleanAsset(asset.src);
  }

  try {
    logActivity('info', 'Đang tải ảnh quiz để gửi Gemini', detail);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = typeof setTimeout === 'function'
      ? setTimeout(() => controller?.abort(), 12_000)
      : null;
    let response;
    try {
      response = await fetch(asset.src, {
        credentials: 'include',
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch (fetchError) {
      if (fetchError?.name === 'AbortError') throw new Error('Timeout sau 12 giây');
      throw fetchError;
    } finally {
      if (timeout !== null && typeof clearTimeout === 'function') clearTimeout(timeout);
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    if (!blob.type.startsWith('image/') || blob.size > 5 * 1024 * 1024) {
      throw new Error('Ảnh không hợp lệ hoặc lớn hơn 5 MB');
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('Không đọc được ảnh'));
      reader.readAsDataURL(blob);
    });
    logActivity(
      'success',
      'Đã chuẩn bị ảnh quiz cho Gemini',
      `${detail} · ${Math.ceil(blob.size / 1024)} KB · ${blob.type}`,
    );
    return cleanAsset(dataUrl);
  } catch (error) {
    let imageFailure = error;
    try {
      // Nếu CSP của Moodle chặn fetch trong content script, service worker có
      // host permission sẽ tải bytes trực tiếp. Đây cũng tránh canvas bị taint
      // khi ảnh thực tế được Moodle redirect sang nguồn không cùng origin.
      const backgroundResult = await browser.runtime.sendMessage({
        type: MESSAGE.FETCH_QUIZ_IMAGE,
        url: asset.src,
      });
      if (backgroundResult?.ok && /^data:image\//i.test(backgroundResult.dataUrl || '')) {
        logActivity('success', 'Đã chuẩn bị ảnh quiz qua service worker', detail);
        return cleanAsset(backgroundResult.dataUrl);
      }
      if (backgroundResult?.error) throw new Error(`Service worker: ${backgroundResult.error}`);

      // fetch() trong isolated world có thể bị CSP/connect-src của Moodle chặn dù
      // chính thẻ img của câu hỏi được phép dùng session hiện tại. Nếu ảnh gốc
      // chưa tải (lazy loading), tạo một Image cùng origin để trình duyệt tải nó
      // theo ngữ cảnh trang trước khi đọc pixels qua canvas.
      let image = asset.element;
      if (!image?.naturalWidth || !image?.naturalHeight) {
        image = new Image();
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('Timed out loading rendered image')), 10_000);
          image.onload = () => {
            clearTimeout(timeout);
            resolve();
          };
          image.onerror = () => {
            clearTimeout(timeout);
            reject(new Error('Rendered image could not be loaded'));
          };
          image.src = asset.src;
        });
      }
      if (!image.naturalWidth || !image.naturalHeight) throw new Error('Image has no readable pixels');
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Canvas is unavailable');
      context.drawImage(image, 0, 0);
      const dataUrl = canvas.toDataURL('image/png');
      if (!/^data:image\/png;base64,/i.test(dataUrl)) throw new Error('Canvas image is unavailable');
      logActivity('success', 'Đã chuẩn bị ảnh quiz từ trang Moodle', detail);
      return cleanAsset(dataUrl);
    } catch (fallbackError) {
      console.warn('Cannot use rendered quiz image fallback:', asset.src, fallbackError);
      const primaryReason = error.message || String(error);
      const fallbackReason = fallbackError.message || String(fallbackError);
      imageFailure = new Error(`fetch: ${primaryReason} · ảnh trên trang: ${fallbackReason}`);
      if (imageFailure !== error) {
        logActivity('warn', 'Không thể tải ảnh quiz cho Gemini', `${detail} · ${imageFailure.message}`);
        return cleanAsset();
      }
    }
    console.warn('Không thể đọc ảnh quiz để gửi AI:', asset.src, error);
    logActivity(
      'warn',
      'Không thể tải ảnh quiz cho Gemini',
      `${detail} · ${error.message || String(error)}`,
    );
    return cleanAsset();
  }
}

async function prepareVisionAssets(assets) {
  const sourceAssets = assets || [];
  if (!sourceAssets.length) return [];
  const work = Promise.all(sourceAssets.map(toImageDataUrl));
  // Fetch timeout does not cover the service-worker/rendered-image fallback.
  // Bound the complete asset preparation so a broken image cannot stall a quiz.
  if (typeof setTimeout !== 'function') return work;
  const timeoutMs = 30_000;
  let timeoutId;
  try {
    return await Promise.race([
      work,
      new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          console.warn('Quiz image preparation timed out:', timeoutMs);
          logActivity('warn', 'Chuẩn bị ảnh quiz quá thời gian', `${timeoutMs / 1000} giây`);
          resolve(sourceAssets.map((asset) => ({ src: asset.src, alt: asset.alt })));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined && typeof clearTimeout === 'function') clearTimeout(timeoutId);
  }
}

function readQuestion(node) {
  const {
    name,
    inputId,
    questionId,
    slot
  } = readQuestionName(node);

  const options = readOptions(node);

  return {
    name,
    inputId,
    questionId,
    slot,

    qno: readQuestionNumber(node),
    type: readQuestionType(node),
    stem: clean(
      node.querySelector('.qtext')?.textContent
    ),

    assets: readAssets(node, options),
    options,

    selectedIndexes: options
      .map((option, index) =>
        option.selected ? index : -1
      )
      .filter((index) => index >= 0),
  };
}

// Moodle có thể nạp câu hỏi trong iframe (lazy loading): không đọc được DOM bên trong.
function detectDeferredFrames(doc) {
  return [...doc.querySelectorAll('iframe')].filter((frame) =>
    /question|qview/i.test(`${frame.src || ''} ${frame.className || ''}`),
  ).length;
}

export function extractQuizQuestions(provider, doc = document) {
  const nodes = provider.findQuizQuestionNodes?.(doc) ?? [];
  const questions = nodes
    .map(readQuestion)
    .filter((question) => question.stem || question.name);
  return { questions, deferredFrames: detectDeferredFrames(doc) };
}

// Moodle render câu hỏi không theo thứ tự slot, nên sắp lại để JSON đọc đúng như trang.
function sortBySlot(questions) {
  return questions
    .map((question, index) => ({ question, index }))
    .sort((a, b) => {
      const left = a.question.slot ?? Number.POSITIVE_INFINITY;
      const right = b.question.slot ?? Number.POSITIVE_INFINITY;
      return left === right ? a.index - b.index : left - right;
    })
    .map((entry) => entry.question);
}

// Trang giới thiệu có ?id=, trang làm bài chỉ có ?attempt=/?cmid=. Giữ dữ liệu khi còn trùng quiz
// và trùng lượt; đổi quiz hoặc mở lượt mới thì bắt đầu lại để không trộn hai lượt.
async function mergeIntoDump(meta, questions) {
  const previous = await readQuizDump();
  const sameQuiz = Boolean(
    previous && (meta.quizId === null || meta.quizId === previous.quizId),
  );
  const sameAttempt = Boolean(
    sameQuiz && (meta.attemptId === null || meta.attemptId === previous.attemptId),
  );
  const byName = new Map(
    (sameQuiz && sameAttempt ? previous.questions : []).map((q) => [q.name, q]),
  );
  for (const question of questions) {
    if (question.name && !byName.has(question.name)) byName.set(question.name, question);
  }
  const dump = {
    quizId: meta.quizId ?? (sameQuiz ? previous.quizId : null),
    quizName: meta.quizName,
    courseId: meta.courseId,
    attemptId: meta.attemptId ?? (sameQuiz ? previous.attemptId : null),
    url: location.href,
    capturedAt: new Date().toISOString(),
    questions: sortBySlot([...byName.values()]),
  };
  await browser.storage.local.set({ [QUIZ_DUMP_KEY]: dump });
  return dump;
}



async function requestSuggestionWithRetry(question, maxRetries = 3) {
  let lastError = null;
  let attemptsUsed = 0;
  // Fetch image assets once per question request loop, not once per retry.
  const preparedAssets = await prepareVisionAssets(question.assets);

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    attemptsUsed = attempt;
    try {

      const answer = await browser.runtime.sendMessage({
        type: 'SUGGEST_QUIZ_ANSWER',

        payload: {
          stem: question.stem,
          type: question.type,
          quizName: readQuizMeta().quizName,
          options: question.options,
          assets: preparedAssets,
        },
      });
      logSuggestionDiagnostics(
        answer,
        question.qno || question.name || clean(question.stem).slice(0, 60),
      );

      // Có response hợp lệ thì trả ngay
      if (answer?.values?.length || answer?.value) {
        return answer;
      }

      // Nếu background trả về object lỗi
      if (answer?.error) {
        throw new Error(answer.error);
      }

      // UNKNOWN/content rỗng cũng phải dùng hết ba lượt thử trước khi fallback.
      throw new Error(answer?.why || 'LLM không đưa ra đáp án hợp lệ.');

    } catch (error) {
      lastError = error;

      console.warn(
        `LLM lỗi lần ${attempt}/${maxRetries}:`,
        error
      );
      logActivity('warn', `LLM lỗi lần ${attempt}/${maxRetries}`, error?.message || String(error));

      // Lỗi thiết lập/quyền không thể được xử lý bằng cách gọi lại cùng request.
      // Dừng ngay để không tạo thêm log lỗi và không gửi request thừa.
      const message = error?.message || String(error);
      if (
        attempt >= maxRetries ||
        /liên kết tài khoản|nhập API Auth|không có lựa chọn|Vernal đang tắt/i.test(message)
      ) {
        break;
      }

      // Nghỉ một chút trước khi thử lại
      const delayMs = 700 * attempt;


      await new Promise((resolve) =>
        setTimeout(resolve, delayMs)
      );
    }
  }

  const exhausted = lastError || new Error('Không gọi được LLM sau nhiều lần thử.');
  exhausted.retriesExhausted = attemptsUsed >= maxRetries;
  throw exhausted;
}

function logSuggestionDiagnostics(answer, label) {
  const diagnostics = answer?.diagnostics;
  if (!diagnostics) return;
  const attempts = diagnostics.attempts || [];
  for (const attempt of attempts) {
    if (attempt?.action === 'retry-without-response-format') {
      logActivity('warn', `LLM tương thích định dạng lần ${label}`, 'Thử lại không dùng response format');
    }
    if (attempt?.empty || attempt?.finishReason === 'length' || attempt?.finishReason === 'max_tokens') {
      logActivity('warn', `LLM hết token lần ${label}`, 'Tăng ngân sách token cho lần thử tiếp theo');
    }
  }
  const summary = [
    `model=${diagnostics.model || 'unknown'}`,
    'reasoningMode=model-default',
    `finishReason=${diagnostics.finishReason || 'unknown'}`,
    diagnostics.completionTokens == null ? null : `completionTokens=${diagnostics.completionTokens}`,
    diagnostics.reasoningTokens == null ? null : `reasoningTokens=${diagnostics.reasoningTokens}`,
    answer?.why ? `why=${answer.why}` : null,
  ].filter(Boolean).join(' · ');
  logActivity('info', `LLM diagnostics (${label})`, summary);
}

// Gọi AI rồi tự chọn đáp án. Không còn panel hiển thị nên chỉ trả kết quả và ghi log.
async function askSuggestion(question) {
  const label =
    question.qno || question.name || clean(question.stem).slice(0, 60);

  try {
    const answer = await requestSuggestionWithRetry(question, 3);

    // AI không đưa ra đáp án
    const answerValues = answer?.values?.length ? answer.values : (answer?.value ? [answer.value] : []);
    if (!answerValues.length) {
      await recordLessonFailure(answer?.why || 'Quiz: no answer determined', {
        stage: 'quiz-answer', question: question.stem, questionKey: question.name,
      });

      logActivity(
        'warn',
        `Không chốt được đáp án quiz (${label})`,
        answer?.why || '',
      );

      return {
        success: false,
        reason: 'no-answer',
      };
    }

    // Tìm câu hỏi và click radio
    const clicked = await clickQuestionOptionByValue(
      question,
      answerValues
    );

    // Có đáp án nhưng click lỗi
    if (!clicked) {
      await recordLessonFailure('Quiz: could not select the answer', {
        stage: 'quiz-answer', question: question.stem, questionKey: question.name,
      });

      logActivity(
        'warn',
        `AI có đáp án nhưng không chọn được (${label})`,
        answer.label,
      );

      return {
        success: false,
        reason: 'click-failed',
        value: answerValues[0],
        values: answerValues,
        label: answer.label,
      };
    }

    logActivity('success', `AI đã chọn đáp án quiz (${label})`, answer.label);

    return {
      success: true,
      value: answerValues[0],
      values: answerValues,
      label: answer.label,
    };

  } catch (error) {
    // Chỉ đoán ngẫu nhiên sau khi đã thực sự dùng hết ba lần gọi AI; lỗi cấu hình
    // (API key/tài khoản) vẫn được báo thẳng thay vì âm thầm chọn đáp án.
    if (error?.retriesExhausted && question.options?.length) {
      const option = question.options[Math.floor(Math.random() * question.options.length)];
      const randomValues = question.type === 'multi' ? [option.value] : option.value;
      const clicked = await clickQuestionOptionByValue(question, randomValues);
      logActivity(
        clicked ? 'warn' : 'error',
        clicked
          ? `AI thất bại 3 lần — chọn ngẫu nhiên đáp án quiz (${label})`
          : `AI thất bại 3 lần — không chọn được đáp án ngẫu nhiên (${label})`,
        option.label,
      );
      if (clicked) return { success: true, random: true, value: option.value, label: option.label };
    }
    // Gọi AI/API bị lỗi
    await recordLessonFailure(error.message || String(error), {
      stage: 'quiz-answer', question: question.stem, questionKey: question.name,
    });

    logActivity('error', `Gọi AI cho quiz thất bại (${label})`, error.message || String(error));

    return {
      success: false,
      reason: 'error',
      error: error.message || String(error),
    };
  }
}

// Tự trả lời mọi câu có lựa chọn rồi tự bấm Hoàn thành nếu tất cả đều thành công.
async function processQuizQuestions(questions) {
  const jobs = questions.filter((question) => question.options?.length);


  let allQuestionsSuccessful = true;
  let successCount = 0;

  for (let i = 0; i < jobs.length; i++) {
    const question = jobs[i];

    const questionKey =
      question.name ||
      question.inputId ||
      question.qno ||
      question.stem;

    if (!questionKey) {
      console.warn('Không tạo được key cho câu hỏi:', question);
      continue;
    }

    // Câu này đã xử lý trong lần load / lần quét trước
    const previousResult = autoAnsweredQuestions.get(questionKey);

    if (previousResult) {
      if (previousResult.success) {
        successCount++;


        continue;
      }

      // Map có kết quả thất bại thì coi như cả bài chưa xong
      allQuestionsSuccessful = false;
      continue;
    }

    logActivity(
      'info',
      `Đang nhờ AI trả lời câu ${i + 1}/${jobs.length}`,
      question.qno || questionKey,
    );

    const aiResult = await askSuggestion(question);

    // Thành công
    if (aiResult?.success) {
      successCount++;

      // Lưu trong RAM để tránh hỏi lại trong cùng lần load
      autoAnsweredQuestions.set(questionKey, aiResult);

      // Lưu vào sessionStorage để nếu Moodle reload thì vẫn nhớ câu đã xử lý
      saveAnsweredQuestion(currentAttemptId, questionKey, aiResult);

      continue;
    }

    // Không có đáp án
    if (aiResult?.reason === 'no-answer') {
      allQuestionsSuccessful = false;

      console.warn(`AI không xác định được câu ${i + 1}:`, question);
      continue;
    }

    // AI trả đáp án nhưng click DOM thất bại
    if (aiResult?.reason === 'click-failed') {
      allQuestionsSuccessful = false;

      console.warn(`Click thất bại câu ${i + 1}:`, aiResult);
      continue;
    }

    // Lỗi API / JSON / LLM
    if (aiResult?.reason === 'error') {
      allQuestionsSuccessful = false;

      console.error(`AI lỗi câu ${i + 1}:`, aiResult);
      continue;
    }
  }

  if (jobs.length === 0) return;

  if (allQuestionsSuccessful && successCount === jobs.length) {
    // Đã từng bấm Hoàn thành trong lần load này rồi
    if (currentAttemptId !== null && wasFinishClicked(currentAttemptId)) {
      return;
    }

    const finishButton = findFinishButton();

    if (!finishButton) {
      console.warn('Đã trả lời hết nhưng không tìm thấy nút Hoàn thành.');
      logActivity('warn', 'Đã trả lời hết nhưng không thấy nút Hoàn thành');
      return;
    }

    // Lưu trạng thái TRƯỚC khi click để Moodle reload vẫn nhớ.
    if (currentAttemptId !== null) markFinishClicked(currentAttemptId);

    await clickWithDelay(finishButton);


    logActivity('success', 'Đã bấm Hoàn thành quiz');
    return;
  }

  console.warn(
    `Không tự hoàn thành vì chỉ thành công ${successCount}/${jobs.length} câu.`
  );

  logActivity(
    'warn',
    `Chỉ trả lời được ${successCount}/${jobs.length} câu · không tự nộp bài`,
  );
}


function findSubmitAllButton() {
  const elements = [
    ...document.querySelectorAll(
      'button, input[type="button"], input[type="submit"], a'
    ),
  ];

  return elements.find((element) => {
    const text = clean(
      element.textContent ||
      element.value ||
      ''
    ).toLowerCase();

    return (
      text.includes('nộp bài và kết thúc') ||
      text.includes('submit all and finish')
    );
  }) || null;
}

function findFinalConfirmButton() {
  // Chỉ tìm modal/dialog đang hiển thị.
  const dialogs = [
    ...document.querySelectorAll(
      '.modal.show, [role="dialog"], .modal[aria-modal="true"]'
    ),
  ];

  for (const dialog of dialogs) {
    // Bỏ qua dialog đang ẩn.
    const style = window.getComputedStyle(dialog);

    if (
      style.display === 'none' ||
      style.visibility === 'hidden'
    ) {
      continue;
    }

    const dialogText = clean(
      dialog.textContent || ''
    ).toLowerCase();

    // Đảm bảo đây đúng là modal xác nhận nộp bài.
    const looksLikeSubmitConfirm =
      dialogText.includes(
        'submit all your answers and finish'
      ) ||
      dialogText.includes(
        'một khi nộp bài'
      );

    if (!looksLikeSubmitConfirm) {
      continue;
    }

    const buttons = [
      ...dialog.querySelectorAll(
        'button, input[type="button"], input[type="submit"], a'
      ),
    ];

    const confirmButton = buttons.find((element) => {
      const text = clean(
        element.textContent ||
        element.value ||
        ''
      ).toLowerCase();

      return (
        text === 'nộp bài và kết thúc' ||
        text === 'submit all and finish'
      );
    });

    if (confirmButton) {
      return confirmButton;
    }
  }

  return null;
}

const confirmedStartButtons = new WeakSet();
let startConfirmationPending = false;

function findQuizStartConfirmationButton() {
  const dialogs = document.querySelectorAll(
    '.modal, [role="dialog"], .moodle-dialogue',
  );
  for (const dialog of dialogs) {
    const style = window.getComputedStyle(dialog);
    if (dialog.hidden || dialog.getAttribute('aria-hidden') === 'true' ||
      style.display === 'none' || style.visibility === 'hidden' ||
      !dialog.getClientRects().length) continue;

    const text = clean(dialog.textContent).toLowerCase();
    if (!dialog.querySelector('form#mod_quiz_preflight_form, form[action*="startattempt.php"]') &&
      !/bắt đầu làm bài|start attempt|start quiz|giới hạn thời gian|time limit/.test(text)) continue;

    const button = [...dialog.querySelectorAll('button, input[type="submit"], input[type="button"]')]
      .find(element => {
        const label = clean(element.textContent || element.value).toLowerCase();
        return /^(bắt đầu làm bài|bắt đầu bài làm|start attempt|start quiz)$/.test(label) &&
          !element.disabled && element.getAttribute('aria-disabled') !== 'true' &&
          element.getClientRects().length;
      });
    if (button) return button;
  }
  return null;
}

async function confirmQuizStartIfNeeded() {
  // Preflight belongs to the entry page, never the attempt/summary/review flow.
  if (location.pathname !== '/mod/quiz/view.php' || startConfirmationPending) return false;
  const settings = await settingsStore.get();
  if (settings.extensionEnabled === false || !settings.quizExportEnabled || !settings.autoStartQuiz ||
    (settings.allowedDomains.length && !settings.allowedDomains.includes(location.hostname))) return false;
  const button = findQuizStartConfirmationButton();
  if (!button || confirmedStartButtons.has(button) || startConfirmationPending) return false;

  startConfirmationPending = true;
  confirmedStartButtons.add(button);
  try {
    const clicked = await clickWithDelay(button);
    if (!clicked) confirmedStartButtons.delete(button);
    return clicked;
  } catch (error) {
    confirmedStartButtons.delete(button);
    await recordLessonFailure(error.message || String(error), { stage: 'quiz-start' });
    return false;
  } finally {
    startConfirmationPending = false;
  }
}

function isQuizSummaryPage() {
  const bodyText = clean(
    document.body?.textContent
  ).toLowerCase();

  const hasSubmitButton = [
    ...document.querySelectorAll(
      'button, input[type="submit"], input[type="button"], a'
    ),
  ].some((element) => {
    const text = clean(
      element.textContent ||
      element.value ||
      ''
    ).toLowerCase();

    return (
      text.includes('nộp bài và kết thúc') ||
      text.includes('submit all and finish')
    );
  });

  const looksLikeSummary =
    bodyText.includes('tóm tắt lần làm bài') ||
    bodyText.includes('summary of attempt');

  return hasSubmitButton || looksLikeSummary;
}

function findFinishButton() {
  const elements = [
    ...document.querySelectorAll(
      'button, input[type="button"], input[type="submit"], a'
    ),
  ];

  return elements.find((element) => {
    const text = (
      element.textContent ||
      element.value ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();

    return text.toLowerCase().startsWith('hoàn thành');
  }) || null;
}

function findQuestionNode(question) {
  if (!question?.name) return null;

  const input = [
    ...document.querySelectorAll(
      '.answer input[type="radio"], .answer input[type="checkbox"]'
    ),
  ].find((input) => input.name === question.name);

  if (!input) return null;

  // Moodle thường bọc toàn bộ câu hỏi trong .que
  return input.closest('.que') || input.closest('.question') || input.parentElement;
}


async function clickQuestionOptionByValue(question, value) {
  const node = findQuestionNode(question);
  if (!node) return false;

  const inputs = [...node.querySelectorAll(
    '.answer input[type="radio"], .answer input[type="checkbox"]',
  )];
  const options = question.options || [];
  const values = Array.isArray(value) ? value.map(String) : [String(value)];
  const multi = inputs.some((input) => input.type === 'checkbox');
  const identity = (input, index) => String(options[index]?.value ?? (
    input.type === 'checkbox' && input.name ? input.name : input.value
  ));
  const desired = new Set(multi ? values : values.slice(0, 1));
  const targets = inputs.map((input, index) => ({ input, key: identity(input, index) }));
  if (!targets.some(({ key }) => desired.has(key))) return false;

  for (const { input, key } of targets) {
    if (input.checked === desired.has(key)) continue;
    if (!await clickWithDelay(input)) return false;
  }
  return targets.every(({ input, key }) => input.checked === desired.has(key));
}

// Đã bấm nút Bắt đầu trong lần tải trang này chưa. Guard nằm ở module scope vì
// mountQuizExtractor có thể chạy cả hai đường init; bấm hai lần là tốn hai lượt.
let currentAttemptId = null;
let startClicked = false;

const autoAnsweredQuestions = new Map();

function getAttemptStateKey(attemptId) {
  return `vernal_quiz_state_${attemptId || 'unknown'}`;
}

function clearAttemptState(attemptId) {
  if (!attemptId) return;

  try {
    sessionStorage.removeItem(getAttemptStateKey(attemptId));
  } catch (error) {
    console.warn('Cannot clear quiz attempt state:', error);
  }

  if (currentAttemptId === attemptId) {
    autoAnsweredQuestions.clear();
    currentAttemptId = null;
  }
}

function isQuizReviewPage() {
  return location.pathname.endsWith('/mod/quiz/review.php');
}

function clearCompletedAttemptStates() {
  if (isQuizReviewPage()) {
    clearAttemptState(readQuizMeta().attemptId);
    return;
  }

  if (!location.pathname.endsWith('/mod/quiz/view.php')) return;

  // Review links in the attempt history identify submitted attempts exactly.
  for (const link of document.querySelectorAll('.quizattemptsummary a[href]')) {
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin || !url.pathname.endsWith('/mod/quiz/review.php')) {
      continue;
    }
    clearAttemptState(Number(url.searchParams.get('attempt')) || null);
  }
}

function readAttemptState(attemptId) {
  try {
    const raw = sessionStorage.getItem(
      getAttemptStateKey(attemptId)
    );

    if (!raw) {
      return {
        finishClicked: false,
        submitClicked: false,
        confirmClicked: false,
        answeredQuestions: {},
      };
    }

    const parsed = JSON.parse(raw);

    return {
      finishClicked: Boolean(parsed.finishClicked),
      submitClicked: Boolean(parsed.submitClicked),
      confirmClicked: Boolean(parsed.confirmClicked),

      answeredQuestions:
        parsed.answeredQuestions &&
        typeof parsed.answeredQuestions === 'object'
          ? parsed.answeredQuestions
          : {},
    };

  } catch (error) {
    console.warn(
      'Không đọc được trạng thái attempt:',
      error
    );

    return {
      finishClicked: false,
      submitClicked: false,
      confirmClicked: false,
      answeredQuestions: {},
    };
  }
}

function saveAttemptState(attemptId, state) {
  if (!attemptId) return;

  try {
    sessionStorage.setItem(
      getAttemptStateKey(attemptId),
      JSON.stringify(state)
    );
  } catch (error) {
    console.warn(
      'Không lưu được trạng thái attempt:',
      error
    );
  }
}

function markFinishClicked(attemptId) {
  if (!attemptId) return;

  const state = readAttemptState(attemptId);

  state.finishClicked = true;

  saveAttemptState(attemptId, state);
}

function wasFinishClicked(attemptId) {
  if (!attemptId) return false;

  return readAttemptState(attemptId).finishClicked;
}

function markSubmitClicked(attemptId) {
  if (!attemptId) return;

  const state = readAttemptState(attemptId);

  state.submitClicked = true;

  saveAttemptState(attemptId, state);
}

function wasSubmitClicked(attemptId) {
  if (!attemptId) return false;

  return readAttemptState(attemptId).submitClicked;
}

function markConfirmClicked(attemptId) {
  if (!attemptId) return;

  const state = readAttemptState(attemptId);

  state.confirmClicked = true;

  saveAttemptState(attemptId, state);
}

function wasConfirmClicked(attemptId) {
  if (!attemptId) return false;

  return readAttemptState(attemptId).confirmClicked;
}

function saveAnsweredQuestion(
  attemptId,
  questionKey,
  result
) {
  if (!attemptId || !questionKey) return;

  const state = readAttemptState(attemptId);

  state.answeredQuestions[questionKey] = result;

  saveAttemptState(attemptId, state);
}

function restoreAnsweredQuestions(attemptId) {
  if (!attemptId) {
    return;
  }

  const state = readAttemptState(attemptId);

  for (
    const [questionKey, result]
    of Object.entries(state.answeredQuestions)
  ) {
    if (!autoAnsweredQuestions.has(questionKey)) {
      autoAnsweredQuestions.set(
        questionKey,
        result
      );
    }
  }
}

export function mountQuizExtractor(provider) {
  if (!provider.isQuizPage?.(location)) return;
  clearCompletedAttemptStates();
  if (isQuizReviewPage()) return;
  let observer;
  let timer;
  let stopped = false;
  let rescanInFlight = false;
  // Tự trả lời quiz ngay khi bật công tắc, đồng thời tôn trọng giới hạn domain sẵn có.
  settingsStore.get().then(async (settings) => {
    if (stopped || settings.extensionEnabled === false || !settings.quizExportEnabled) return;
    const { allowedDomains } = settings;
    if (allowedDomains.length && !allowedDomains.includes(location.hostname)) return;

    const isAttempt =
      provider.isQuizAttemptPage?.(location);

    // QUAN TRỌNG:
    // Summary không được phép chạy autoStart,
    // nếu không có thể click nút quay lại attempt.
    const isSummary =
      isQuizSummaryPage();

    const startButton =
      (isAttempt || isSummary)
        ? null
        : provider.findQuizStartButton?.(document);

    // Người dùng đã chọn tự bấm: mỗi lần tải trang bắt đầu thì vào thẳng bài.
    if (
      !isSummary &&
      startButton &&
      settings.autoStartQuiz &&
      !startClicked
    ) {
      startClicked = true;


      await clickWithDelay(startButton);

      logActivity('info', 'Đã bấm nút Bắt đầu quiz', location.pathname);
    }

    // Trang một-câu-một-trang thì Moodle nạp lại toàn trang; trang gom nhiều câu thì cần quan sát DOM.
    observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => runRescan(), RESCAN_DEBOUNCE_MS);
    });
    observer.observe(document.documentElement, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'disabled', 'aria-disabled'],
    });

    await runRescan();
  }).catch(error => recordLessonFailure(error.message || String(error), {stage: 'quiz'}));

  async function runRescan(manual = false) {
    if (rescanInFlight) return;
    rescanInFlight = true;
    try {
      await rescanCore(manual);
    } finally {
      rescanInFlight = false;
    }
  }

  async function rescanCore(manual = false) {
    if (stopped || (await settingsStore.get()).extensionEnabled === false) return;
    clearCompletedAttemptStates();
    if (isQuizReviewPage()) return;

    if (await confirmQuizStartIfNeeded()) return;

    // =========================================
    // 0. MODAL XÁC NHẬN NỘP BÀI CUỐI
    //
    // PHẢI kiểm tra trước Summary.
    // Vì khi modal mở, trang phía sau vẫn là Summary.
    // =========================================
    const finalConfirmButton =
      findFinalConfirmButton();

    if (finalConfirmButton) {

      const meta = readQuizMeta();

      // Chặn click lặp do MutationObserver gọi rescan nhiều lần.
      if (
        meta.attemptId !== null &&
        wasConfirmClicked(meta.attemptId)
      ) {

        logActivity('info', 'Đã xác nhận nộp bài trước đó'
        );

        return;
      }

      // Quan trọng: lưu trạng thái TRƯỚC khi click.
      if (meta.attemptId !== null) {
        markConfirmClicked(meta.attemptId);
      }

      logActivity('info', 'Đang xác nhận nộp bài cuối cùng...'
      );


      const clicked =
        await clickWithDelay(finalConfirmButton);

      if (!clicked) {
        console.warn(
          'Nút xác nhận đã rời DOM trước khi click.'
        );
        await recordLessonFailure('Quiz: final submission confirmation could not be clicked', {stage: 'quiz-submit'});

        // Nếu click thật sự thất bại thì cho phép retry.
        if (meta.attemptId !== null) {
          const state =
            readAttemptState(meta.attemptId);

          state.confirmClicked = false;

          saveAttemptState(
            meta.attemptId,
            state
          );
        }

        logActivity('info', 'Click xác nhận cuối thất bại · sẽ thử lại'
        );

        return;
      }


      logActivity('info', 'Đã xác nhận nộp bài'
      );

      return;
    }

    // =========================================
    // 1. TRANG SUMMARY
    // =========================================
    if (isQuizSummaryPage()) {

      logActivity('info', 'Đã vào trang Summary · không gọi LLM lại'
      );

      const meta = readQuizMeta();

      const submitAllButton =
        findSubmitAllButton();

      if (!submitAllButton) {

        logActivity('info', 'Đã vào trang Summary · chưa thấy nút Nộp bài và kết thúc'
        );

        return;
      }


      // Nếu đã click submit trước đó thì không click lại
      if (
        meta.attemptId !== null &&
        wasSubmitClicked(meta.attemptId)
      ) {

        logActivity('info', 'Đã bấm Nộp bài và kết thúc trước đó'
        );

        return;
      }

      // Đánh dấu TRƯỚC khi click
      if (meta.attemptId !== null) {
        markSubmitClicked(meta.attemptId);
      }

      logActivity('info', 'Đang bấm Nộp bài và kết thúc...'
      );


    const clicked = await clickWithDelay(submitAllButton);

    if (!clicked) {
      console.warn(
        'Click Nộp bài và kết thúc thất bại.'
      );
      await recordLessonFailure('Quiz: submit button could not be clicked', {stage: 'quiz-submit'});

      if (meta.attemptId !== null) {
        const state =
          readAttemptState(meta.attemptId);

        state.submitClicked = false;

        saveAttemptState(
          meta.attemptId,
          state
        );
      }

      return;
    }


    // Modal thường được tạo bằng JS sau click.
    // MutationObserver sẽ bắt nó.
    // Gọi thêm rescan sau một khoảng ngắn để dự phòng.
    setTimeout(() => {
      runRescan();
    }, 600);

    return;
    }

    const { questions, deferredFrames } =
      extractQuizQuestions(provider);
    if (!questions.length) {
      // Trang chưa có câu hỏi (hoặc còn nằm trong iframe): chỉ ghi log, không tự nộp bài.
      if (deferredFrames) {
        logActivity(
          'warn',
          `Moodle đang tải câu hỏi trong iframe · ${deferredFrames} khung chưa đọc được`,
        );
      } else if (manual) {
        logActivity('info', 'Không tìm thấy câu hỏi nào trên trang này');
      }
      return;
    }
    const meta = readQuizMeta();

    // =========================================
    // 1. NẾU ĐỔI SANG ATTEMPT MỚI
    //    → XÓA DỮ LIỆU RAM CỦA ATTEMPT CŨ TRƯỚC
    // =========================================
    if (
      currentAttemptId !== null &&
      meta.attemptId !== null &&
      meta.attemptId !== currentAttemptId
    ) {

      autoAnsweredQuestions.clear();

      if (currentAttemptId !== null) {
        sessionStorage.removeItem(
          getAttemptStateKey(currentAttemptId)
        );
      }
    }

    // =========================================
    // 2. RESTORE DỮ LIỆU CỦA ATTEMPT HIỆN TẠI
    // =========================================
    if (meta.attemptId !== null) {
      restoreAnsweredQuestions(meta.attemptId);


      // =======================================
      // 3. GHI NHỚ ATTEMPT HIỆN TẠI
      // =======================================
      currentAttemptId = meta.attemptId;
    }

    const dump = await mergeIntoDump(
      meta,
      questions
    );

    const signature = `${meta.attemptId ?? ''}:${dump.questions.length}`;

    // Chỉ xử lý khi bộ câu hỏi đổi (trang mới, attempt mới hoặc Moodle nạp thêm câu)
    // để rescan do MutationObserver không gọi lại AI và không lặp log.
    if (signature !== lastExtractSignature) {
      lastExtractSignature = signature;

      logActivity(
        'info',
        `Đã trích xuất ${dump.questions.length} câu hỏi quiz`,
        meta.quizName,
      );

      if (deferredFrames) {
        logActivity(
          'warn',
          `${deferredFrames} câu hỏi còn nằm trong iframe, chưa đọc được`,
        );
      }

      await processQuizQuestions(dump.questions);
    }
  }

  return () => {
    stopped = true;
    clearTimeout(timer);
    observer?.disconnect();
  };
}
