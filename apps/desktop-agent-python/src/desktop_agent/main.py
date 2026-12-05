"""Console entry point for the Python Desktop Agent."""

from __future__ import annotations

import asyncio
import ctypes
import json
import signal
import sys
from datetime import UTC, datetime
from functools import partial

from .client import AgentClient, AgentEventPump
from .config import AgentOptions
from .execution import CommandDispatcher, PlaceholderDesktopActionExecutor
from .policy import AgentCommandPolicy
from .redaction import redact_text
from .wechat_ingress import IdentityHasher
from .windows_executor import create_windows_executor


def write_log(level: str, message: str) -> None:
    print(
        json.dumps(
            {
                "timestamp": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
                "level": level,
                "message": redact_text(message),
            },
            ensure_ascii=True,
        ),
        flush=True,
    )


def _create_wechat_pump(options: AgentOptions, read_event: asyncio.Event) -> AgentEventPump:
    # Imported lazily because the Windows backend import resolves pywinauto on Windows only.
    from .wechat_ingress import WeChatMessageEncoder, WeChatMessagePump, WeChatMessageSource
    from .wechat_source import WeChatUiAMessageSource
    from .wechat_visual_source import ControlServerVisualExtractor, WeChatVisualMessageSource
    from .windows_backend import PywinautoWindowsBackend

    hasher = IdentityHasher(options.identity_key)
    encoder = WeChatMessageEncoder(hasher)
    backend = PywinautoWindowsBackend()
    source: WeChatMessageSource
    if options.wechat_ingress_mode == "visual":
        extractor = ControlServerVisualExtractor(options.control_server_http_url)
        source = WeChatVisualMessageSource(
            backend,
            extractor,
            process_name=options.wechat_process_name,
            expected_conversation=options.wechat_visual_expected_conversation,
            message_region=options.wechat_visual_message_region,
            title_region=options.wechat_visual_title_region,
            ignored_content_prefixes=(
                "任务 ",
                "无法识别该指令。",
                "该指令包含本助手不支持的操作",
                "【HOS-VACK】",
            ),
            incremental_only=True,
            skip_initial_messages=True,
            log=lambda message: write_log("information", message),
        )
    else:
        source = WeChatUiAMessageSource(backend, process_name=options.wechat_process_name)
    return WeChatMessagePump(
        source,
        encoder,
        trigger=read_event,
        log=lambda message: write_log("information", message),
    )


def _disable_windows_quick_edit() -> None:
    if sys.platform != "win32":
        return
    try:
        windll = getattr(ctypes, "windll", None)
        if windll is None:
            return
        handle = windll.kernel32.GetStdHandle(-10)
        mode = ctypes.c_uint32()
        if windll.kernel32.GetConsoleMode(handle, ctypes.byref(mode)):
            windll.kernel32.SetConsoleMode(handle, mode.value & ~0x0040)
    except Exception:
        pass


async def run() -> None:
    _disable_windows_quick_edit()
    options = AgentOptions.from_environment()
    identity_hasher = IdentityHasher(options.identity_key) if options.identity_key else None
    conversation_identifier = (
        partial(identity_hasher.identifier, "conversation") if identity_hasher is not None else None
    )
    visual_reply_helper = None
    if options.wechat_send_mode in {"visual", "auto"}:
        from .wechat_visual_source import ControlServerVisualExtractor, VisualWeChatReplyHelper

        visual_reply_helper = VisualWeChatReplyHelper(
            ControlServerVisualExtractor(options.control_server_http_url)
        )
    executor = (
        create_windows_executor(
            allowed_processes=options.allowed_processes,
            artifact_directory=options.artifact_directory,
            wechat_process_name=options.wechat_process_name,
            coordinate_mouse_profile=options.coordinate_mouse_profile,
            conversation_identifier=conversation_identifier,
            wechat_send_mode=options.wechat_send_mode,
            visual_reply_helper=visual_reply_helper,
        )
        if options.windows_automation_enabled
        else PlaceholderDesktopActionExecutor()
    )
    wechat_read_event = asyncio.Event()
    handler = CommandDispatcher(
        executor,
        policy=AgentCommandPolicy(options.allowed_actions),
        wechat_read_event=wechat_read_event,
    )
    message_pump = (
        _create_wechat_pump(options, wechat_read_event) if options.wechat_ingress_enabled else None
    )
    client = AgentClient(
        options,
        handler,
        message_pump=message_pump,
        log=lambda message: write_log("information", message),
    )
    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    sigint_count = 0

    def _request_stop() -> None:
        if not stop_event.is_set():
            write_log("information", "Stopping Python Desktop Agent...")
            stop_event.set()

    def _handle_signal(_signum: int, _frame: object) -> None:
        nonlocal sigint_count
        sigint_count += 1
        if sigint_count >= 2:
            raise KeyboardInterrupt
        try:
            loop.call_soon_threadsafe(_request_stop)
        except RuntimeError:
            pass

    for shutdown_signal in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(shutdown_signal, _request_stop)
        except NotImplementedError:
            try:
                signal.signal(shutdown_signal, _handle_signal)
            except (OSError, ValueError):
                pass

    write_log(
        "information",
        (
            f"Python Desktop Agent starting (ingress={options.wechat_ingress_mode}, "
            f"send={options.wechat_send_mode})."
        ),
    )
    if not options.windows_automation_enabled:
        write_log(
            "warning",
            "Desktop actions use a placeholder executor and will return NOT_IMPLEMENTED.",
        )
    await client.run(stop_event)


def main() -> int:
    try:
        asyncio.run(run())
    except KeyboardInterrupt:
        write_log("information", "Python Desktop Agent stopped.")
    except ValueError as error:
        write_log("error", str(error))
        return 1
    return 0
