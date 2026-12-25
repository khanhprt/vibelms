#!/usr/bin/env python3
"""Kiểm tra gateway chat-completions bằng payload giống Vernal.

Không lưu API key vào file. Chạy:
    python test_api.py

Có thể dùng biến môi trường để tránh nhập key trên màn hình:
    $env:VILAO_API_KEY = "key-moi"
    python test_api.py
"""

from __future__ import annotations

import getpass
import argparse
import json
import os
import sys
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

DEFAULT_ENDPOINT = "https://api.vilao.ai/v1/chat/completions"
DEFAULT_MAX_TOKENS = 512
TIMEOUT_SECONDS = 45


def log(step: str, message: str) -> None:
    print(f"[{step}] {message}")


def ask(label: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{label}{suffix}: ").strip()
    return value or default


def classify_http_error(status: int, body: str) -> str:
    text = body.lower()
    if status in (401, 403):
        if status == 401:
            return "API key thiếu, sai, hết hạn hoặc không được gateway chấp nhận."
        if "permission" in text or "forbidden" in text or "not allowed" in text:
            return "Gateway đã nhận request nhưng API key/tài khoản không có quyền dùng endpoint hoặc model này."
        return "Gateway từ chối quyền truy cập; cần kiểm tra API key, tài khoản, endpoint và model được cấp phép."
    if status == 404:
        return "Endpoint hoặc model không tồn tại trên gateway; kiểm tra URL và tên model chính xác."
    if status in (400, 422):
        return "Request không hợp lệ hoặc gateway không hỗ trợ một trường trong payload; xem chi tiết lỗi bên dưới."
    if status == 429:
        return "Đã vượt giới hạn tốc độ/quota; thử lại sau hoặc kiểm tra hạn mức tài khoản."
    if 500 <= status <= 599:
        return "Gateway/model server gặp lỗi nội bộ; thử lại sau và kiểm tra trạng thái dịch vụ."
    return "Gateway trả lỗi HTTP chưa được phân loại; xem chi tiết response bên dưới."


def safe_json_text(raw: bytes) -> str:
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.dumps(json.loads(text), ensure_ascii=False, indent=2)
    except json.JSONDecodeError:
        return text[:4000]


def send_request(endpoint: str, api_key: str, payload: dict[str, Any], *, origin: str | None = None) -> tuple[int, str]:
    request = Request(
        endpoint,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Vernal-api-diagnostic/1.0",
            **({"Origin": origin} if origin else {}),
        },
        method="POST",
    )
    try:
        with urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return response.status, safe_json_text(response.read())
    except HTTPError as error:
        return error.code, safe_json_text(error.read())


def run_test(name: str, endpoint: str, api_key: str, payload: dict[str, Any], *, origin: str | None = None) -> bool:
    log("SEND", f"{name} | model={payload.get('model')} | endpoint={endpoint}")
    log("SEND", f"max_tokens={payload.get('max_tokens')} | messages={len(payload.get('messages', []))}")
    started = time.monotonic()
    try:
        status, response_text = send_request(endpoint, api_key, payload, origin=origin)
    except URLError as error:
        reason = getattr(error, "reason", error)
        log("ERROR", f"Không kết nối được gateway: {reason}")
        log("CAUSE", "Kiểm tra mạng, DNS, proxy, endpoint và firewall.")
        return False
    except TimeoutError:
        log("ERROR", f"Gateway không phản hồi trong {TIMEOUT_SECONDS} giây.")
        log("CAUSE", "Có thể gateway đang chậm, endpoint sai hoặc mạng/proxy chặn request.")
        return False
    except Exception as error:  # noqa: BLE001 - diagnostic script must explain unexpected failures
        log("ERROR", f"Lỗi không dự kiến: {type(error).__name__}: {error}")
        return False

    elapsed = time.monotonic() - started
    log("RECV", f"HTTP {status} sau {elapsed:.2f}s")
    if status < 200 or status >= 300:
        log("CAUSE", classify_http_error(status, response_text))
        log("DETAIL", response_text)
        return False

    log("OK", "Gateway chấp nhận request.")
    log("DETAIL", response_text)
    try:
        parsed = json.loads(response_text)
        choices = parsed.get("choices") or []
        if not choices:
            log("WARN", "HTTP 200 nhưng response không có choices; gateway có thể dùng response format khác.")
        else:
            choice = choices[0]
            finish_reason = choice.get("finish_reason")
            content = (choice.get("message") or {}).get("content")
            log("RESULT", f"finish_reason={finish_reason!r} | content_present={bool(content)}")
            if finish_reason in ("length", "max_tokens"):
                log("CAUSE", "Model bị dừng vì hết max_tokens; tăng ngân sách token.")
            if not content:
                log("CAUSE", "HTTP 200 nhưng nội dung rỗng; kiểm tra finish_reason và cấu hình reasoning.")
    except json.JSONDecodeError:
        log("WARN", "HTTP 200 nhưng response không phải JSON.")
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description="Compare gateway requests with and without extension Origin.")
    parser.add_argument("--origin", help="Copy the chrome-extension://... Origin from DevTools (no API key).")
    args = parser.parse_args()
    if args.origin and (not args.origin.startswith("chrome-extension://") or
                        any(char in args.origin for char in "\r\n")):
        parser.error("--origin must be a chrome-extension://... origin without line breaks")
    print("=" * 72)
    print("Vernal LLM gateway API diagnostic")
    print("Script không lưu API key và không in API key ra log.")
    print("=" * 72)

    # Endpoint theo tài liệu Vilao, cố định để tránh nhập nhầm URL.
    endpoint = DEFAULT_ENDPOINT
    log("CONFIG", f"Endpoint cố định: {endpoint}")
    model = ask("Model")
    if not model:
        log("ERROR", "Model không được để trống.")
        return 2

    api_key = os.environ.get("VILAO_API_KEY")
    if api_key:
        log("AUTH", "Đang dùng VILAO_API_KEY từ biến môi trường.")
    else:
        api_key = getpass.getpass("API key (không hiển thị): ").strip()
    if not api_key:
        log("ERROR", "API key không được để trống.")
        return 2

    simple_payload = {
        "model": model,
        "max_tokens": DEFAULT_MAX_TOKENS,
        "messages": [
            {"role": "system", "content": "Bạn là trợ lý kiểm tra API. Trả lời ngắn gọn."},
            {"role": "user", "content": "Hãy trả lời đúng một từ: OK"},
        ],
    }
    forum_payload = {
        "model": model,
        "max_tokens": 800,
        "response_format": {"type": "json_object"},
        "reasoning_effort": "none",
        "enable_thinking": False,
        "chat_template_kwargs": {"enable_thinking": False},
        "messages": [
            {
                "role": "system",
                "content": (
                    "Bạn đang viết phản hồi ngắn cho diễn đàn học tập. "
                    "Chỉ trả về đúng JSON hợp lệ, không markdown, theo cấu trúc "
                    '{"title":"Phúc đáp","content":"Nội dung phản hồi"}. '
                    "Không viết nội dung ngoài JSON."
                ),
            },
            {
                "role": "user",
                "content": (
                    "Môn học: Kiểm tra API\n"
                    "Chương/Bài: Mô phỏng\n\n"
                    "Nội dung discussion cần phúc đáp:\n"
                    "Hãy giải thích ngắn gọn vì sao cần xác thực API."
                ),
            },
        ],
    }

    simple_ok = run_test("1/2 request tối giản", endpoint, api_key, simple_payload)
    print()
    forum_ok = run_test("2/2 request mô phỏng forum", endpoint, api_key, forum_payload)
    print()
    log("SUMMARY", f"simple={'PASS' if simple_ok else 'FAIL'} | forum={'PASS' if forum_ok else 'FAIL'}")
    if simple_ok and not forum_ok:
        log("DIAGNOSIS", "Key/model cơ bản hoạt động nhưng payload forum bị từ chối; kiểm tra response_format và các cờ reasoning.")
    elif not simple_ok and not forum_ok:
        log("DIAGNOSIS", "Request tối giản đã thất bại; ưu tiên kiểm tra API key, quyền model và endpoint trước khi sửa prompt forum.")
    elif simple_ok and forum_ok:
        log("DIAGNOSIS", "Endpoint, key, model và payload forum mô phỏng đều hoạt động; lỗi trong extension có thể do settings/key khác hoặc request thực tế khác.")
    origin_ok = True
    if args.origin:
        print()
        log("CONFIG", f"Comparing identical forum payload with Origin: {args.origin}")
        origin_ok = run_test("Forum + extension Origin", endpoint, api_key, forum_payload, origin=args.origin)
        if forum_ok and not origin_ok:
            log("DIAGNOSIS", "Forum succeeds without Origin but fails with extension Origin; inspect gateway origin policy and server logs.")
        elif forum_ok and origin_ok:
            log("DIAGNOSIS", "Both Origin variants pass in Python; Origin alone does not reproduce the extension failure. Compare actual prompt, stored credentials and remaining browser headers.")
    return 0 if simple_ok and forum_ok and origin_ok else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        print("\n[STOP] Đã hủy bởi người dùng.")
        raise SystemExit(130)
