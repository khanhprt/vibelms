export async function requestLlmWithRetry(message, { parse, shouldContinue = () => true } = {}) {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!shouldContinue()) return null;
    try {
      const response = await browser.runtime.sendMessage(message);
      if (!shouldContinue()) return null;
      if (response?.error) throw new Error(response.error);
      if (response == null) throw new Error('LLM không trả phản hồi từ background.');
      return parse ? parse(response) : response;
    } catch (error) {
      const detail = error?.message || String(error);
      console.warn(`LLM ${message.type}: lần ${attempt}/${maxAttempts} thất bại:`, detail);
      // 401/403 cannot be fixed by retrying the same credential/model.
      if (/LLM gateway trả về (401|403)\b/i.test(detail)) {
        const authError = new Error(`LLM bị từ chối quyền truy cập, không retry: ${detail}`);
        authError.authFailure = true;
        authError.retriesExhausted = true;
        throw authError;
      }
      if (attempt === maxAttempts)
        throw new Error(`LLM thất bại sau ${maxAttempts} lần thử: ${detail}`);
      await new Promise(resolve => setTimeout(resolve, 700 * attempt));
    }
  }
}
