import { settingsStore } from '../shared/settings-store.js';

const VILAO_CHAT_COMPLETIONS_URL = 'https://api.vilao.ai/v1/chat/completions';
const JSON_RESPONSE_FORMAT = { type: 'json_object' };

const REQUEST_TIMEOUT_MS = 120_000;
const INITIAL_TOKEN_BUDGET = 8192;
const RETRY_TOKEN_BUDGET = 16384;

function extractContent(response) {
  const content =
    response?.choices?.[0]?.message?.content ??
    response?.content ??
    response?.draft ??
    '';

  if (typeof content === 'string') {
    return content;
  }

  // Một số API có thể trả content dạng array
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        return item?.text || item?.content || '';
      })
      .join('');
  }

  return String(content || '');
}

// LLM hay bọc JSON trong ```json; bỏ hết rồi mới parse.
function parseSuggestion(response) {
  const content = extractContent(response);

  if (!content || !content.trim()) {
    throw new Error('LLM trả về content rỗng.');
  }

  const raw = content
    .replace(/^```json\s*/i, '')
    .replace(/```$/i, '')
    .trim();

  if (!raw) {
    throw new Error('LLM trả về JSON rỗng.');
  }

  let parsed;

  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error('Không parse được JSON từ LLM:', raw);
    throw new Error(`LLM trả về JSON không hợp lệ: ${raw}`);
  }

  if (!parsed || typeof parsed !== 'object' ||
    (!Array.isArray(parsed.values) && typeof parsed.value !== 'string') ||
    typeof parsed.why !== 'string' || !parsed.why.trim()) {
    throw new Error(
      `LLM không trả về đủ value/values và why: ${raw}`
    );
  }

  return parsed;
}

function buildPrompt({ stem, type, quizName, options, assets = [] }) {
  const lines = options.map(
    (option, index) =>
      `Lựa chọn ${index + 1}${option.displayLabel ? ` (nhãn hiển thị: ${option.displayLabel})` : ''}: ${option.label} [value=${JSON.stringify(String(option.value))}]`,
  );

  const allowedValues = options.map((option) => String(option.value));

  const sentImageCount = getVisionImages(assets).length;
  const imageDescriptions = assets.map((asset, index) => {
    const scope = asset.optionValue != null
      ? `lựa chọn value=${JSON.stringify(String(asset.optionValue))}` : 'phần đề bài';
    const imageIndex = assets.slice(0, index + 1).filter(item => getVisionImages([item]).length).length;
    return `- ${getVisionImages([asset]).length ? `Ảnh đính kèm ${imageIndex}` : 'Ảnh KHÔNG tải được'} thuộc ${scope}${asset.alt ? `; mô tả: ${asset.alt}` : ''}`;
  }).join('\n');
  const imageNote = assets.length
    ? `\nCó ${sentImageCount}/${assets.length} ảnh được gửi. Đối chiếu vị trí ảnh theo danh sách sau:\n${imageDescriptions}\nNếu ảnh thiết yếu bị thiếu, trả UNKNOWN; không đoán nội dung ảnh bị mất.`
    : '';

  const selectionNote = type === 'single' || type === 'truefalse'
    ? `\nLoại câu hỏi: CHỈ CHỌN MỘT đáp án (radio).
Đề yêu cầu một phương án phù hợp nhất, không yêu cầu liệt kê mọi phát biểu có thể đúng.
Nếu nhiều phương án đúng theo nghĩa rộng, đối chiếu phạm vi câu hỏi, thuật ngữ chuyên ngành và cách phân loại thường dùng trong môn học để chọn phương án trực tiếp, điển hình và sát ý đề nhất.
Không trả UNKNOWN chỉ vì "nhiều phương án đúng" hoặc "không có lựa chọn ghép". Khi thiếu tài liệu môn học nhưng vẫn có thể so sánh các phương án, chọn phương án có căn cứ mạnh nhất và giải thích ngắn gọn tiêu chí lựa chọn; không khẳng định chắc chắn nếu còn chưa chắc.
Chỉ trả UNKNOWN khi thiếu dữ liệu thiết yếu (ví dụ hình ảnh hoặc tham chiếu bị mất) khiến không thể đánh giá các phương án. Không tự tạo đáp án ghép hay trả nhiều value.`
    : type === 'multi'
      ? '\nLoại câu hỏi: CHỌN NHIỀU đáp án (checkbox). Đánh giá từng lựa chọn và trả tất cả value đúng, không chỉ một value.'
      : '';

  return `${quizName ? `Bài/quiz: ${quizName}\n` : ''}Câu hỏi: ${stem}${imageNote}${selectionNote}

Các lựa chọn:
${lines.join('\n')}

Quy tắc đọc lựa chọn ghép và tham chiếu:
- Các số "Lựa chọn 1, 2, ..." chỉ dùng để liệt kê, không phải ký hiệu mệnh đề của đề bài.
- "a và b", "b và c", "cả a, b, c", "tất cả các phương án trên" là các lựa chọn ghép. Không kết luận thiếu dữ liệu chỉ vì lựa chọn dùng ký hiệu thay vì lặp lại nội dung.
- Trước tiên xác định các mệnh đề đơn trong câu hỏi và các lựa chọn, đánh giá từng mệnh đề bằng kiến thức môn học, rồi đối chiếu với lựa chọn ghép.
- Nếu đề định nghĩa a/b/c trong phần câu hỏi, dùng đúng định nghĩa đó. Nếu ký hiệu tham chiếu nhãn phương án, dùng nhãn gốc được hiển thị; phân biệt nhãn lựa chọn với ký hiệu mệnh đề khi đề sử dụng cả hai.
- Các phương án có thể bị xáo trộn. Không tự gán a/b/c cho các mệnh đề đơn theo thứ tự đang hiển thị, không suy ra thứ tự gốc chỉ từ vị trí, và không dùng tham chiếu vòng (một lựa chọn ghép tham chiếu chính nó).
- Chỉ chọn lựa chọn ghép khi xác định được nội dung các mệnh đề mà nó tham chiếu và tất cả các mệnh đề đó đều đúng. Nếu còn nhiều cách hiểu dẫn tới các đáp án khác nhau, trả UNKNOWN và nêu ngắn gọn tham chiếu nào mơ hồ.

Hãy chọn đáp án đúng và trả về CHÍNH XÁC value của ${type === 'multi' ? 'tất cả lựa chọn đúng' : 'một lựa chọn đúng nhất'}.

Các value hợp lệ:
${allowedValues.map((value) => JSON.stringify(value)).join(', ')}

Chỉ trả về JSON hợp lệ, không markdown, đúng cấu trúc:
${type === 'multi'
    ? '{"values":["<value đúng>","<value đúng khác nếu có>"],"why":"<một câu ngắn giải thích>"}'
    : '{"value":"<value của đáp án đúng hoặc UNKNOWN>","why":"<một câu ngắn giải thích>"}'}
${type === 'multi' ? 'Nếu không đủ dữ liệu để xác định toàn bộ đáp án, trả {"values":["UNKNOWN"],"why":"<lý do>"}.' : ''}`;
}

function getVisionImages(assets = []) {
  return assets
    .map((asset) => asset?.dataUrl || asset?.src || '')
    .filter((url) => /^data:image\//i.test(url));
}

function createUserContent(prompt, assets) {
  const images = getVisionImages(assets);
  if (!images.length) return prompt;
  return [
    { type: 'text', text: prompt },
    ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
}


export async function suggestAnswer({ stem, type, quizName, options, assets }, { signal } = {}) {
  const settings = await settingsStore.get();
  const { llmApiKey, llmModel, llmEndpoint, quizVisionModel } = settings;

  if (!llmApiKey) {
    throw new Error('Hãy nhập API Auth trong Cài đặt.');
  }

  if (!options?.length) {
    throw new Error('Câu hỏi không có lựa chọn để gợi ý.');
  }

  const prompt = buildPrompt({
    stem,
    type,
    quizName,
    options,
    assets,
  });
  const userContent = createUserContent(prompt, assets);
  const model = Array.isArray(userContent)
    ? (quizVisionModel || 'gemini-3.8-flash')
    : llmModel;

  const requestBody = {
    model,
    max_tokens: INITIAL_TOKEN_BUDGET,
    response_format: JSON_RESPONSE_FORMAT,
    // Let each gateway/model use its native reasoning defaults. Do not mix
    // provider-specific thinking flags into this OpenAI-compatible request.
    messages: [
      {
        role: 'system',
        content:
          'Bạn là trợ lý giải trắc nghiệm theo ngữ cảnh môn học. ' +
          'Tuân thủ loại câu hỏi và quy tắc lựa chọn trong yêu cầu. ' +
          'Với câu chỉ chọn một đáp án, hãy chọn phương án phù hợp nhất dù có phương án khác đúng theo nghĩa rộng. ' +
          'Với câu chọn nhiều đáp án, trả toàn bộ các value đúng trong mảng values. ' +
          'Chỉ trình bày kết quả cuối cùng và lý do ngắn; không trình bày quá trình suy nghĩ. ' +
          'Bắt buộc chỉ trả về đúng một JSON object. ' +
          'Không markdown, không code block, không nội dung ngoài JSON. ' +
          'JSON có why và value (chọn một) hoặc values (chọn nhiều). ' +
          'Mỗi value phải thuộc danh sách cho phép hoặc "UNKNOWN".',
      },

      {
        role: 'user',
        content: userContent,
      },
    ],
  };

  const headers = {
    'Content-Type': 'application/json',
    ...(llmApiKey
      ? {
          Authorization: `Bearer ${llmApiKey}`,
        }
      : {}),
  };

  const endpoint = llmEndpoint || VILAO_CHAT_COMPLETIONS_URL;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const attempts = [];
  let body = requestBody;
  let formatRetried = false;
  let budgetRetried = false;

  try {
    // At most one compatibility retry and one larger-token retry per call.
    for (;;) {
      const response = await fetch(endpoint, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
      });
      if ((response.status === 400 || response.status === 422) && !formatRetried) {
        attempts.push({ status: response.status, action: 'retry-without-response-format' });
        formatRetried = true;
        body = { ...body };
        delete body.response_format;
        continue;
      }
      if (!response.ok) {
        let detail = '';
        try {
          const payload = await response.json();
          const message = payload?.error?.message ||
            (typeof payload?.error === 'string' ? payload.error : payload?.message);
          if (typeof message === 'string') detail = ` ${message}`;
        } catch { /* Gateway may return HTML. */ }
        throw new Error(`LLM gateway trả về ${response.status}.${detail}`);
      }
      const payload = await response.json();
      if (payload?.error) {
        throw new Error(`LLM gateway: ${typeof payload.error === 'string' ? payload.error : payload.error.message || 'Phản hồi chứa lỗi'}`);
      }
      const choice = payload?.choices?.[0];
      const finishReason = choice?.finish_reason || 'unknown';
      const reasoningTokens = payload?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
      const completionTokens = payload?.usage?.completion_tokens ?? null;
      const empty = !extractContent(payload).trim();
      attempts.push({ model: payload?.model || model, finishReason, reasoningTokens,
        completionTokens, maxTokens: body.max_tokens, empty });
      if (finishReason === 'length' || finishReason === 'max_tokens' || empty) {
        if (!budgetRetried && (finishReason === 'length' || finishReason === 'max_tokens' ||
          (typeof reasoningTokens === 'number' && reasoningTokens > 0))) {
          budgetRetried = true;
          body = { ...body, max_tokens: RETRY_TOKEN_BUDGET };
          continue;
        }
        throw new Error(`LLM ${payload?.model || model}: ${empty ? 'content rỗng' : 'hết ngân sách token'}; finish_reason=${finishReason}; reasoning_tokens=${reasoningTokens ?? 'không báo'}; max_tokens=${body.max_tokens}.`);
      }
      if (finishReason !== 'unknown' && finishReason !== 'stop') {
        throw new Error(`LLM không hoàn tất đáp án: finish_reason=${finishReason}.`);
      }
      const parsed = parseSuggestion(payload);
      const rawValues = Array.isArray(parsed.values) ? parsed.values : [parsed.value];
      if (!rawValues.length || rawValues.some(value => typeof value !== 'string')) {
        throw new Error('LLM trả về danh sách values rỗng hoặc sai kiểu.');
      }
      const values = [...new Set(rawValues.map(value => value.trim()))];
      const diagnostics = { model: payload?.model || model, requestedModel: model,
        reasoningMode: 'model-default', finishReason, reasoningTokens, completionTokens, attempts };
      if (values.length === 1 && values[0].toUpperCase() === 'UNKNOWN') {
        return { value: null, values: [], label: null, why: parsed.why, diagnostics };
      }
      if (type !== 'multi' && values.length !== 1) {
        throw new Error('LLM trả nhiều đáp án cho câu chỉ chọn một.');
      }
      const selectedOptions = values.map(value => options.find(option => String(option.value) === value));
      if (selectedOptions.some(option => !option)) {
        throw new Error(`LLM trả về value không hợp lệ: ${values.join(', ')}`);
      }
      return { value: values[0], values,
        label: selectedOptions.map(option => option.label).join(' | '), why: parsed.why, diagnostics };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    const detail = timedOut ? `LLM quá thời gian ${REQUEST_TIMEOUT_MS / 1000}s.` : error.message || String(error);
    throw new Error(`${detail} [model=${model}; reasoning=model-default; attempts=${JSON.stringify(attempts)}]`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
