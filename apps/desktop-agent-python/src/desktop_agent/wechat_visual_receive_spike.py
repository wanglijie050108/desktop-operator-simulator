"""Visual (screenshot + AI vision) WeChat preflight inspection and 20-round receive spike.

Provides two entrypoints:
* ``inspect_main`` (``desktop-agent-wechat-visual-inspect``): read-only check that the
  target chat window yields non-black, non-uniform pixels via ``capture_window_png``.
  Writes only numeric stats (dimensions, non-black ratio, unique sample count) — never
  saves screenshots or chat text.
* ``main`` (``desktop-agent-wechat-visual-receive``): repeatable 20-round semi-manual
  "visual receive -> deduplicate -> (optional UIA reply)" spike matching
  ``wechat_receive_spike.py`` safety rules.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import secrets
import sys
import unicodedata
from collections import Counter
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from time import perf_counter
from typing import Literal, Protocol

from .config import DEFAULT_ARTIFACT_DIRECTORY, DEFAULT_SERVER_HTTP_URL
from .wechat_ingress import (
    IdentityHasher,
    MessageDeduplicator,
    VisibleChatMessage,
    WeChatMessageEncoder,
    WeChatMessageSource,
)
from .wechat_visual_source import (
    DEFAULT_TITLE_REGION,
    ChatWindowCaptureBackend,
    ControlServerVisualExtractor,
    ImageFrameStats,
    NormalizedRegion,
    PillowImageProcessor,
    WeChatVisualMessageSource,
    compute_composer_click_point,
    parse_normalized_region,
    parse_optional_message_region,
    validate_loopback_http_url,
)
from .windows_executor import (
    DesktopActionFailure,
    ElementBounds,
    ScreenPoint,
    WindowTarget,
    normalize_process_name,
)

SPIKE_ITERATIONS = 20
PASS_RATE = 0.90
MAXIMUM_SPIKE_ITERATIONS = 100
MAXIMUM_CONVERSATION_LENGTH = 500
DEFAULT_RECEIVE_TIMEOUT_SECONDS = 120.0
RECEIVE_POLL_INTERVAL_SECONDS = 0.5
PROBE_TEXT_PREFIX = "【HOS-VRECV】"
REPLY_TEXT_PREFIX = "【HOS-VACK】"
ALLOWED_CHAT_PROCESSES = frozenset({"wechat", "weixin", "qq"})
_PROCESS_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")


class VisualSpikeBackend(ChatWindowCaptureBackend, Protocol):
    def send_chat_text(self, target: WindowTarget, text: str) -> None: ...

    def send_chat_text_at_point(
        self, target: WindowTarget, point: ScreenPoint, text: str
    ) -> None: ...

    def window_bounds(self, target: WindowTarget) -> ElementBounds: ...

    def activate(self, target: WindowTarget) -> None: ...

    def is_foreground(self, target: WindowTarget) -> bool: ...

    def release_inputs(self) -> None: ...

    def environment_metadata(self) -> dict[str, str | int]: ...


@dataclass(frozen=True, slots=True)
class VisualInspectReport:
    captured_at: str
    target_process: str
    window_handle: int
    layout_mode: str
    message_region: tuple[float, float, float, float]
    window_stats: ImageFrameStats
    message_crop_stats: ImageFrameStats
    environment: dict[str, str | int]

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=True, indent=2)


@dataclass(frozen=True, slots=True)
class WeChatVisualReceiveSpikeOptions:
    process_name: str
    expected_conversation: str
    control_server_http_url: str
    message_region: NormalizedRegion | None
    title_region: NormalizedRegion | None
    reply_mode: Literal["uia", "visual", "auto", "none"]
    confirmed: bool
    iterations: int
    artifact_directory: Path
    identity_key: bytes
    receive_timeout: float
    trace: bool = False


@dataclass(frozen=True, slots=True)
class WeChatVisualReceiveIteration:
    iteration: int
    succeeded: bool
    duration_ms: int
    error_code: str | None
    received_matches: int
    dedupe_suppressed: bool
    stale_suppressed: int
    reply_sent: bool


@dataclass(frozen=True, slots=True)
class WeChatVisualReceiveSpikeReport:
    started_at: str
    finished_at: str
    target_process: str
    expected_conversation_hash: str
    expected_conversation_length: int
    reply_mode: str
    requested_iterations: int
    success_count: int
    success_rate: float
    passed: bool
    environment: dict[str, str | int]
    error_counts: dict[str, int]
    runs: tuple[WeChatVisualReceiveIteration, ...]
    setup_error: str | None = None

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=True, indent=2)


def run_visual_inspect(
    backend: VisualSpikeBackend,
    *,
    process_name: str = "Weixin.exe",
    title_contains: str | None = None,
    message_region: NormalizedRegion | None = None,
    processor: PillowImageProcessor | None = None,
    clock: Callable[[], datetime] | None = None,
) -> VisualInspectReport:
    normalized = _validate_process_name(process_name)
    proc = processor or PillowImageProcessor()
    now = clock or (lambda: datetime.now(UTC))
    environment = backend.environment_metadata()
    target = backend.find_window(normalized, title_contains)
    window_png = backend.capture_window_png(target)
    window_stats = proc.inspect_png(window_png)
    layout_mode: str
    if message_region is None:
        layout = proc.detect_chat_layout(window_png)
        active_region = layout.message_region
        layout_mode = layout.detection_mode
    else:
        active_region = message_region
        layout_mode = "override"
    crop_png = proc.crop_and_resize(window_png, active_region)
    crop_stats = proc.inspect_png(crop_png)
    return VisualInspectReport(
        captured_at=_utc_text(now()),
        target_process=normalized,
        window_handle=target.handle,
        layout_mode=layout_mode,
        message_region=(
            active_region.left,
            active_region.top,
            active_region.right,
            active_region.bottom,
        ),
        window_stats=window_stats,
        message_crop_stats=crop_stats,
        environment=environment,
    )


def load_wechat_visual_receive_spike_options(
    environment: Mapping[str, str] | None = None,
) -> WeChatVisualReceiveSpikeOptions:
    values = os.environ if environment is None else environment
    process_name = _validate_process_name(values.get("WECHAT_PROCESS_NAME", "Weixin.exe"))

    expected_conversation = (values.get("WECHAT_EXPECTED_CONVERSATION") or "").strip()
    if not 1 <= len(expected_conversation) <= MAXIMUM_CONVERSATION_LENGTH:
        raise ValueError(
            "WECHAT_EXPECTED_CONVERSATION must contain 1 to "
            f"{MAXIMUM_CONVERSATION_LENGTH} characters",
        )

    control_server_http_url = validate_loopback_http_url(
        values.get("CONTROL_SERVER_HTTP_URL", DEFAULT_SERVER_HTTP_URL)
    )

    message_region = parse_optional_message_region(values.get("AGENT_WECHAT_VISUAL_MESSAGE_REGION"))
    raw_title_region = values.get("AGENT_WECHAT_VISUAL_TITLE_REGION")
    title_region = (
        None
        if raw_title_region is not None and raw_title_region.strip().lower() == "none"
        else (
            parse_normalized_region(raw_title_region)
            if raw_title_region and raw_title_region.strip()
            else DEFAULT_TITLE_REGION
        )
    )

    raw_reply_mode = (values.get("WECHAT_VISUAL_REPLY_MODE") or "uia").strip().lower()
    if raw_reply_mode not in {"uia", "visual", "auto", "none"}:
        raise ValueError("WECHAT_VISUAL_REPLY_MODE must be uia, visual, auto, or none")
    reply_mode: Literal["uia", "visual", "auto", "none"] = (
        "none"
        if raw_reply_mode == "none"
        else (
            "visual"
            if raw_reply_mode == "visual"
            else ("auto" if raw_reply_mode == "auto" else "uia")
        )
    )

    raw_identity_key = values.get("AGENT_IDENTITY_KEY")
    if not raw_identity_key:
        raise ValueError("AGENT_IDENTITY_KEY is required for the visual receive spike")
    try:
        identity_key = bytes.fromhex(raw_identity_key)
    except ValueError:
        raise ValueError("AGENT_IDENTITY_KEY must be a hex string") from None
    if len(identity_key) < 32:
        raise ValueError("AGENT_IDENTITY_KEY must contain at least 32 bytes")

    iterations_text = (values.get("WECHAT_RECV_SPIKE_ITERATIONS") or str(SPIKE_ITERATIONS)).strip()
    try:
        iterations = int(iterations_text)
    except ValueError:
        raise ValueError("WECHAT_RECV_SPIKE_ITERATIONS must be an integer") from None
    if not 1 <= iterations <= MAXIMUM_SPIKE_ITERATIONS:
        raise ValueError(
            f"WECHAT_RECV_SPIKE_ITERATIONS must be between 1 and {MAXIMUM_SPIKE_ITERATIONS}",
        )

    receive_timeout = _positive_float(
        values.get("WECHAT_RECV_SPIKE_TIMEOUT_SECONDS"),
        DEFAULT_RECEIVE_TIMEOUT_SECONDS,
        "WECHAT_RECV_SPIKE_TIMEOUT_SECONDS",
    )

    artifact_text = values.get("AGENT_ARTIFACT_DIR", str(DEFAULT_ARTIFACT_DIRECTORY))
    if not artifact_text.strip():
        raise ValueError("AGENT_ARTIFACT_DIR must not be empty")

    return WeChatVisualReceiveSpikeOptions(
        process_name=process_name,
        expected_conversation=expected_conversation,
        control_server_http_url=control_server_http_url,
        message_region=message_region,
        title_region=title_region,
        reply_mode=reply_mode,
        confirmed=(values.get("WECHAT_SPIKE_CONFIRM") or "").strip() == "1",
        iterations=iterations,
        artifact_directory=Path(artifact_text),
        identity_key=identity_key,
        receive_timeout=receive_timeout,
        trace=(values.get("WECHAT_VISUAL_SPIKE_TRACE") or "").strip() == "1",
    )


async def run_wechat_visual_receive_spike(
    backend: VisualSpikeBackend,
    source: WeChatMessageSource,
    options: WeChatVisualReceiveSpikeOptions,
    *,
    clock: Callable[[], datetime] | None = None,
    prompt: Callable[[int, str], None] | None = None,
    poll_interval: float = RECEIVE_POLL_INTERVAL_SECONDS,
    deduplicator: MessageDeduplicator | None = None,
) -> WeChatVisualReceiveSpikeReport:
    if options.iterations < 1:
        raise ValueError("Spike iterations must be positive")
    if options.receive_timeout <= 0 or poll_interval <= 0:
        raise ValueError("Spike timeouts and poll interval must be positive")

    now = clock or (lambda: datetime.now(UTC))
    started_at = now()
    environment: dict[str, str | int] = {}
    if not options.confirmed:
        return _build_report(
            started_at,
            now(),
            options,
            environment,
            (),
            "SPIKE_CONFIRMATION_REQUIRED",
        )

    try:
        environment = await asyncio.to_thread(backend.environment_metadata)
        target = await asyncio.to_thread(backend.find_window, options.process_name, None)
    except DesktopActionFailure as error:
        return _build_report(started_at, now(), options, environment, (), error.code)
    except Exception:
        return _build_report(started_at, now(), options, environment, (), "SPIKE_SETUP_FAILED")

    hasher = IdentityHasher(options.identity_key)
    encoder = WeChatMessageEncoder(hasher, clock=now)
    dedupe = deduplicator or MessageDeduplicator()
    prompt_user = prompt or _print_prompt
    seen_fingerprints: set[str] = set()
    runs: list[WeChatVisualReceiveIteration] = []

    for iteration in range(1, options.iterations + 1):
        run_started = perf_counter()
        error_code: str | None = None
        received_matches = 0
        dedupe_suppressed = False
        stale_suppressed = 0
        reply_sent = False
        probe_text = f"{PROBE_TEXT_PREFIX}{iteration:02d}-{secrets.token_hex(3)}"
        reply_text = f"{REPLY_TEXT_PREFIX}{iteration:02d}-{secrets.token_hex(3)}"
        try:
            prompt_user(iteration, probe_text)
            matched = await _wait_for_probe(
                source,
                probe_text,
                options.receive_timeout,
                poll_interval,
                trace=options.trace,
            )
            received_matches = len(matched)
            if not matched:
                raise DesktopActionFailure("MESSAGE_NOT_RECEIVED")

            event = encoder.encode(matched[0])
            fingerprint = event.payload.external_message_id
            if dedupe.contains(fingerprint, now()):
                raise DesktopActionFailure("DUPLICATE_BEFORE_REGISTER")
            dedupe.register(fingerprint, now())

            second_poll = list(await source.poll())
            dedupe_suppressed = dedupe.contains(fingerprint, now())
            if not dedupe_suppressed:
                raise DesktopActionFailure("DEDUPLICATION_FAILED")
            for candidate in second_poll:
                try:
                    candidate_event = encoder.encode(candidate)
                except Exception:
                    continue
                if candidate_event.payload.external_message_id in seen_fingerprints:
                    stale_suppressed += 1

            if options.reply_mode != "none":
                await asyncio.to_thread(backend.activate, target)
                if not await asyncio.to_thread(backend.is_foreground, target):
                    raise DesktopActionFailure("TARGET_WINDOW_NOT_FOREGROUND")
                await asyncio.to_thread(
                    _send_spike_reply,
                    backend,
                    target,
                    reply_text,
                    options.reply_mode,
                )
                reply_sent = True

            seen_fingerprints.add(fingerprint)
        except DesktopActionFailure as error:
            error_code = error.code
        except Exception:
            error_code = "SPIKE_UNEXPECTED_ERROR"
        finally:
            try:
                await asyncio.to_thread(backend.release_inputs)
            except Exception:
                error_code = error_code or "INPUT_RELEASE_FAILED"

        runs.append(
            WeChatVisualReceiveIteration(
                iteration=iteration,
                succeeded=error_code is None,
                duration_ms=max(0, round((perf_counter() - run_started) * 1_000)),
                error_code=error_code,
                received_matches=received_matches,
                dedupe_suppressed=dedupe_suppressed,
                stale_suppressed=stale_suppressed,
                reply_sent=reply_sent,
            )
        )

    return _build_report(started_at, now(), options, environment, tuple(runs), None)


def _send_spike_reply(
    backend: VisualSpikeBackend,
    target: WindowTarget,
    reply_text: str,
    reply_mode: Literal["uia", "visual", "auto", "none"],
) -> None:
    if reply_mode in {"uia", "auto"}:
        try:
            backend.send_chat_text(target, reply_text)
            return
        except DesktopActionFailure as error:
            if reply_mode == "uia" or error.code != "UI_ELEMENT_NOT_FOUND":
                raise
    processor = PillowImageProcessor()
    window_png = backend.capture_window_png(target)
    stats = processor.inspect_png(window_png)
    if not stats.usable:
        raise DesktopActionFailure("CAPTURE_IMAGE_BLANK")
    layout = processor.detect_chat_layout(window_png)
    bounds = backend.window_bounds(target)
    point = compute_composer_click_point(bounds, layout)
    backend.send_chat_text_at_point(target, point, reply_text)


_TRANSIENT_VISUAL_ERRORS = frozenset(
    {"VISION_UNAVAILABLE", "VISION_EXTRACTION_INVALID", "CAPTURE_IMAGE_BLANK"}
)


def _normalize_for_match(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).replace("【", "[").replace("】", "]")
    return re.sub(r"\s+", "", normalized)


async def _wait_for_probe(
    source: WeChatMessageSource,
    probe_text: str,
    timeout: float,
    poll_interval: float,
    *,
    trace: bool = False,
) -> list[VisibleChatMessage]:
    expected = _normalize_for_match(probe_text)
    deadline = asyncio.get_running_loop().time() + timeout
    last_printed_region: NormalizedRegion | None = None
    while True:
        try:
            messages = list(await source.poll())
        except DesktopActionFailure as error:
            if error.code not in _TRANSIENT_VISUAL_ERRORS:
                raise
            print(
                f"[visual-poll] transient error {error.code}, retrying...",
                file=sys.stderr,
                flush=True,
            )
            messages = []
        if trace:
            region = getattr(source, "last_message_region", None)
            if isinstance(region, NormalizedRegion) and region != last_printed_region:
                layout = getattr(source, "last_layout", None)
                mode = getattr(layout, "detection_mode", "override")
                print(
                    f"[visual-layout] mode={mode} "
                    f"region={region.left},{region.top},{region.right},{region.bottom}",
                    file=sys.stderr,
                    flush=True,
                )
                last_printed_region = region
        matched = [
            message for message in messages if expected in _normalize_for_match(message.content)
        ]
        if matched:
            return matched
        if trace and messages:
            print(
                f"[visual-poll] peer={len(messages)} latest={messages[-1].content[:80]!r}",
                file=sys.stderr,
                flush=True,
            )
        if asyncio.get_running_loop().time() >= deadline:
            return []
        await asyncio.sleep(poll_interval)


def _build_report(
    started_at: datetime,
    finished_at: datetime,
    options: WeChatVisualReceiveSpikeOptions,
    environment: dict[str, str | int],
    runs: tuple[WeChatVisualReceiveIteration, ...],
    setup_error: str | None,
) -> WeChatVisualReceiveSpikeReport:
    success_count = sum(run.succeeded for run in runs)
    success_rate = success_count / options.iterations
    errors: Counter[str] = Counter(run.error_code for run in runs if run.error_code is not None)
    if setup_error is not None:
        errors[setup_error] += 1
    return WeChatVisualReceiveSpikeReport(
        started_at=_utc_text(started_at),
        finished_at=_utc_text(finished_at),
        target_process=options.process_name,
        expected_conversation_hash=_digest(options.expected_conversation),
        expected_conversation_length=len(options.expected_conversation),
        reply_mode=options.reply_mode,
        requested_iterations=options.iterations,
        success_count=success_count,
        success_rate=success_rate,
        passed=setup_error is None and success_rate >= PASS_RATE,
        environment=environment,
        error_counts=dict(sorted(errors.items())),
        runs=runs,
        setup_error=setup_error,
    )


def write_report(report: WeChatVisualReceiveSpikeReport, artifact_directory: Path) -> Path:
    report_directory = artifact_directory / "reports"
    report_directory.mkdir(parents=True, exist_ok=True)
    timestamp = report.finished_at.replace("-", "").replace(":", "").replace("T", "-")
    timestamp = timestamp.replace(".", "").replace("Z", "")
    destination = report_directory / f"wechat-visual-receive-spike-{timestamp}.json"
    destination.write_text(f"{report.to_json()}\n", encoding="utf-8")
    return destination


def write_inspect_report(report: VisualInspectReport, artifact_directory: Path) -> Path:
    report_directory = artifact_directory / "reports"
    report_directory.mkdir(parents=True, exist_ok=True)
    timestamp = report.captured_at.replace("-", "").replace(":", "").replace("T", "-")
    timestamp = timestamp.replace(".", "").replace("Z", "")
    destination = report_directory / f"wechat-visual-inspect-{timestamp}.json"
    destination.write_text(f"{report.to_json()}\n", encoding="utf-8")
    return destination


def _print_prompt(iteration: int, probe_text: str) -> None:
    print(
        f"ROUND {iteration:02d} 请用手机/第二账号发送：{probe_text}",
        file=sys.stderr,
        flush=True,
    )


def _positive_float(raw: str | None, default: float, name: str) -> float:
    if raw is None or raw.strip() == "":
        return default
    try:
        value = float(raw)
    except ValueError:
        raise ValueError(f"{name} must be a number") from None
    if value <= 0:
        raise ValueError(f"{name} must be positive")
    return value


def _validate_process_name(value: str) -> str:
    if (
        Path(value).name != value
        or _PROCESS_NAME_PATTERN.fullmatch(value) is None
        or "\\" in value
        or "/" in value
    ):
        raise ValueError("WECHAT_PROCESS_NAME must be a pure process name")
    normalized = normalize_process_name(value)
    if normalized not in ALLOWED_CHAT_PROCESSES:
        raise ValueError("WECHAT_PROCESS_NAME is not an allowed chat process")
    return normalized


def _normalize(value: str) -> str:
    return unicodedata.normalize("NFKC", value).strip()


def _digest(value: str) -> str:
    return hashlib.sha256(_normalize(value).encode()).hexdigest()


def _utc_text(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def inspect_main() -> int:
    if sys.platform != "win32":
        print('{"errorCode":"WINDOWS_REQUIRED"}')
        return 2
    process_name = os.environ.get("WECHAT_PROCESS_NAME", "Weixin.exe")
    title_contains = os.environ.get("WECHAT_WINDOW_TITLE_CONTAINS")
    message_region = parse_optional_message_region(
        os.environ.get("AGENT_WECHAT_VISUAL_MESSAGE_REGION")
    )
    artifact_dir = Path(os.environ.get("AGENT_ARTIFACT_DIR", str(DEFAULT_ARTIFACT_DIRECTORY)))

    from .windows_backend import PywinautoWindowsBackend

    backend = PywinautoWindowsBackend()
    try:
        report = run_visual_inspect(
            backend,
            process_name=process_name,
            title_contains=title_contains,
            message_region=message_region,
        )
    except DesktopActionFailure as error:
        print(json.dumps({"errorCode": error.code}, ensure_ascii=True))
        return 1
    destination = write_inspect_report(report, artifact_dir)
    print(
        json.dumps(
            {
                "usable": report.window_stats.usable and report.message_crop_stats.usable,
                "windowSize": [report.window_stats.width, report.window_stats.height],
                "layoutMode": report.layout_mode,
                "messageRegion": list(report.message_region),
                "nonBlackRatio": report.message_crop_stats.non_black_ratio,
                "report": str(destination),
            },
            ensure_ascii=True,
        )
    )
    return 0 if (report.window_stats.usable and report.message_crop_stats.usable) else 1


def main() -> int:
    if sys.platform != "win32":
        print('{"errorCode":"WINDOWS_REQUIRED"}')
        return 2

    try:
        options = load_wechat_visual_receive_spike_options()
    except ValueError:
        print('{"errorCode":"INVALID_SPIKE_CONFIGURATION"}')
        return 2

    from .windows_backend import PywinautoWindowsBackend

    backend = PywinautoWindowsBackend()
    extractor = ControlServerVisualExtractor(options.control_server_http_url)
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        process_name=options.process_name,
        expected_conversation=options.expected_conversation,
        message_region=options.message_region,
        title_region=options.title_region,
        ignored_content_prefixes=(REPLY_TEXT_PREFIX,),
    )
    report = asyncio.run(run_wechat_visual_receive_spike(backend, source, options))
    destination = write_report(report, options.artifact_directory)
    print(
        json.dumps(
            {
                "passed": report.passed,
                "successCount": report.success_count,
                "requestedIterations": report.requested_iterations,
                "setupError": report.setup_error,
                "report": str(destination),
            },
            ensure_ascii=True,
        )
    )
    return 0 if report.passed else 1
