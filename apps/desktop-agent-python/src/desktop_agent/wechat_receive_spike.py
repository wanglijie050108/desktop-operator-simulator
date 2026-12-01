"""Repeatable Windows M0 WeChat receive/dedupe/reply spike.

This tool answers one question before live ingestion is enabled: can the target WeChat
build read a peer message, suppress the same message on a second poll, and reply to the
same conversation? It is deliberately semi-manual: the operator sends a unique probe from
a phone or second account when prompted, so no second automation client or credential is
needed.

The live path is **blocked on the current target** (Weixin 4.2.1.9 / 4.1.12.26 expose no
UIA provider), so this module is exercised with fake sources/backends until a compatible
Windows/WeChat environment is available. It does not read process memory and does not
patch Weixin.dll.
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
from typing import Protocol

from .config import DEFAULT_ARTIFACT_DIRECTORY
from .wechat_ingress import (
    IdentityHasher,
    MessageDeduplicator,
    VisibleChatMessage,
    WeChatMessageEncoder,
    WeChatMessageSource,
)
from .wechat_spike import (
    ConversationTitleLocator,
    WeChatSpikeBackend,
    count_visible_matches,
    resolve_conversation_title,
)
from .windows_executor import DesktopActionFailure, WindowTarget, normalize_process_name

SPIKE_ITERATIONS = 20
PASS_RATE = 0.90
MAXIMUM_SPIKE_ITERATIONS = 100
MAXIMUM_CONVERSATION_LENGTH = 500
MAXIMUM_CONTROL_NODES = 4_000
DEFAULT_RECEIVE_TIMEOUT_SECONDS = 120.0
DEFAULT_REPLY_TIMEOUT_SECONDS = 10.0
RECEIVE_POLL_INTERVAL_SECONDS = 0.5
PROBE_TEXT_PREFIX = "【HOS-RECV】"
REPLY_TEXT_PREFIX = "【HOS-ACK】"
ALLOWED_WECHAT_PROCESSES = frozenset({"wechat", "weixin"})
_PROCESS_NAME_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,100}$")


class ReceiveSpikeSource(WeChatMessageSource, Protocol):
    """Message source consumed by the spike; a fake can be injected in tests."""


@dataclass(frozen=True, slots=True)
class WeChatReceiveSpikeOptions:
    process_name: str
    expected_conversation: str
    title_locator: ConversationTitleLocator
    confirmed: bool
    iterations: int
    artifact_directory: Path
    identity_key: bytes
    receive_timeout: float
    reply_timeout: float


@dataclass(frozen=True, slots=True)
class WeChatReceiveSpikeIteration:
    iteration: int
    succeeded: bool
    duration_ms: int
    error_code: str | None
    received_matches: int
    dedupe_suppressed: bool
    stale_suppressed: int
    reply_observed: bool
    conversation_stable: bool


@dataclass(frozen=True, slots=True)
class WeChatReceiveSpikeReport:
    started_at: str
    finished_at: str
    target_process: str
    expected_conversation_hash: str
    expected_conversation_length: int
    requested_iterations: int
    success_count: int
    success_rate: float
    passed: bool
    environment: dict[str, str | int]
    error_counts: dict[str, int]
    runs: tuple[WeChatReceiveSpikeIteration, ...]
    setup_error: str | None = None

    def to_json(self) -> str:
        return json.dumps(asdict(self), ensure_ascii=True, indent=2)


def load_wechat_receive_spike_options(
    environment: Mapping[str, str] | None = None,
) -> WeChatReceiveSpikeOptions:
    values = os.environ if environment is None else environment
    process_name = _validate_process_name(values.get("WECHAT_PROCESS_NAME", "Weixin.exe"))

    expected_conversation = (values.get("WECHAT_EXPECTED_CONVERSATION") or "").strip()
    if not 1 <= len(expected_conversation) <= MAXIMUM_CONVERSATION_LENGTH:
        raise ValueError(
            "WECHAT_EXPECTED_CONVERSATION must contain 1 to "
            f"{MAXIMUM_CONVERSATION_LENGTH} characters",
        )

    automation_id = (values.get("WECHAT_SPIKE_TITLE_AUTOMATION_ID") or "").strip() or None
    class_name = (values.get("WECHAT_SPIKE_TITLE_CLASS_NAME") or "").strip() or None
    ordinal_text = (values.get("WECHAT_SPIKE_TITLE_ORDINAL") or "1").strip()
    try:
        ordinal = int(ordinal_text)
    except ValueError:
        raise ValueError("WECHAT_SPIKE_TITLE_ORDINAL must be an integer") from None
    if ordinal < 1:
        raise ValueError("WECHAT_SPIKE_TITLE_ORDINAL must be positive")
    if (automation_id is None) == (class_name is None):
        raise ValueError(
            "Configure exactly one of WECHAT_SPIKE_TITLE_AUTOMATION_ID or "
            "WECHAT_SPIKE_TITLE_CLASS_NAME",
        )

    raw_identity_key = values.get("AGENT_IDENTITY_KEY")
    if not raw_identity_key:
        raise ValueError("AGENT_IDENTITY_KEY is required for the receive spike")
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
    reply_timeout = _positive_float(
        values.get("WECHAT_RECV_SPIKE_REPLY_TIMEOUT_SECONDS"),
        DEFAULT_REPLY_TIMEOUT_SECONDS,
        "WECHAT_RECV_SPIKE_REPLY_TIMEOUT_SECONDS",
    )

    artifact_text = values.get("AGENT_ARTIFACT_DIR", str(DEFAULT_ARTIFACT_DIRECTORY))
    if not artifact_text.strip():
        raise ValueError("AGENT_ARTIFACT_DIR must not be empty")

    return WeChatReceiveSpikeOptions(
        process_name=process_name,
        expected_conversation=expected_conversation,
        title_locator=ConversationTitleLocator(
            automation_id=automation_id,
            class_name=class_name,
            ordinal=ordinal,
        ),
        confirmed=(values.get("WECHAT_SPIKE_CONFIRM") or "").strip() == "1",
        iterations=iterations,
        artifact_directory=Path(artifact_text),
        identity_key=identity_key,
        receive_timeout=receive_timeout,
        reply_timeout=reply_timeout,
    )


async def run_wechat_receive_spike(
    backend: WeChatSpikeBackend,
    source: ReceiveSpikeSource,
    options: WeChatReceiveSpikeOptions,
    *,
    clock: Callable[[], datetime] | None = None,
    prompt: Callable[[int, str], None] | None = None,
    poll_interval: float = RECEIVE_POLL_INTERVAL_SECONDS,
    deduplicator: MessageDeduplicator | None = None,
) -> WeChatReceiveSpikeReport:
    if options.iterations < 1:
        raise ValueError("Spike iterations must be positive")
    if options.receive_timeout <= 0 or options.reply_timeout <= 0:
        raise ValueError("Spike timeouts must be positive")
    if poll_interval <= 0:
        raise ValueError("Spike poll interval must be positive")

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
        await _verify_conversation(backend, target, options)
    except DesktopActionFailure as error:
        return _build_report(started_at, now(), options, environment, (), error.code)
    except Exception:
        return _build_report(started_at, now(), options, environment, (), "SPIKE_SETUP_FAILED")

    hasher = IdentityHasher(options.identity_key)
    encoder = WeChatMessageEncoder(hasher, clock=now)
    dedupe = deduplicator or MessageDeduplicator()
    prompt_user = prompt or _print_prompt
    seen_fingerprints: set[str] = set()
    runs: list[WeChatReceiveSpikeIteration] = []

    for iteration in range(1, options.iterations + 1):
        run_started = perf_counter()
        error_code: str | None = None
        received_matches = 0
        dedupe_suppressed = False
        stale_suppressed = 0
        reply_observed = False
        conversation_stable = False
        probe_text = _build_probe_text(iteration)
        reply_text = _build_reply_text(iteration)
        try:
            prompt_user(iteration, probe_text)
            matched = await _wait_for_probe(
                source,
                probe_text,
                options.receive_timeout,
                poll_interval,
            )
            received_matches = len(matched)
            if not matched:
                raise DesktopActionFailure("MESSAGE_NOT_RECEIVED")

            message = matched[0]
            event = encoder.encode(message)
            fingerprint = event.payload.external_message_id
            if dedupe.contains(fingerprint, now()):
                raise DesktopActionFailure("DUPLICATE_BEFORE_REGISTER")
            dedupe.register(fingerprint, now())

            # A second poll must suppress the same fingerprint. Previously seen messages
            # that remain visible must also be recognised as already processed.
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

            await asyncio.to_thread(backend.activate, target)
            if not await asyncio.to_thread(backend.is_foreground, target):
                raise DesktopActionFailure("TARGET_WINDOW_NOT_FOREGROUND")
            await _verify_conversation(backend, target, options)
            await asyncio.to_thread(backend.send_chat_text, target, reply_text)
            reply_observed = (
                await _wait_for_visible_text(
                    backend,
                    target,
                    reply_text,
                    options.reply_timeout,
                    poll_interval,
                )
                > 0
            )
            if not reply_observed:
                raise DesktopActionFailure("REPLY_NOT_OBSERVED")
            await _verify_conversation(backend, target, options)
            conversation_stable = True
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
            WeChatReceiveSpikeIteration(
                iteration=iteration,
                succeeded=error_code is None,
                duration_ms=max(0, round((perf_counter() - run_started) * 1_000)),
                error_code=error_code,
                received_matches=received_matches,
                dedupe_suppressed=dedupe_suppressed,
                stale_suppressed=stale_suppressed,
                reply_observed=reply_observed,
                conversation_stable=conversation_stable,
            )
        )

    return _build_report(started_at, now(), options, environment, tuple(runs), None)


async def _wait_for_probe(
    source: ReceiveSpikeSource,
    probe_text: str,
    timeout: float,
    poll_interval: float,
) -> list[VisibleChatMessage]:
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        messages = list(await source.poll())
        matched = [message for message in messages if probe_text in message.content]
        if matched:
            return matched
        if asyncio.get_running_loop().time() >= deadline:
            return []
        await asyncio.sleep(poll_interval)


async def _wait_for_visible_text(
    backend: WeChatSpikeBackend,
    target: WindowTarget,
    expected: str,
    timeout: float,
    poll_interval: float,
) -> int:
    deadline = asyncio.get_running_loop().time() + timeout
    while True:
        nodes, _ = await asyncio.to_thread(
            backend.collect_control_tree,
            target,
            MAXIMUM_CONTROL_NODES,
        )
        matches = count_visible_matches(nodes, expected)
        if matches > 0:
            return matches
        if asyncio.get_running_loop().time() >= deadline:
            return 0
        await asyncio.sleep(poll_interval)


async def _verify_conversation(
    backend: WeChatSpikeBackend,
    target: WindowTarget,
    options: WeChatReceiveSpikeOptions,
) -> None:
    nodes, _ = await asyncio.to_thread(
        backend.collect_control_tree,
        target,
        MAXIMUM_CONTROL_NODES,
    )
    label = resolve_conversation_title(nodes, options.title_locator)
    if label is None:
        raise DesktopActionFailure("CONVERSATION_TITLE_NOT_FOUND")
    if _normalize(label) != _normalize(options.expected_conversation):
        raise DesktopActionFailure("CONVERSATION_MISMATCH")


def _build_probe_text(iteration: int) -> str:
    return f"{PROBE_TEXT_PREFIX}{iteration:02d}-{secrets.token_hex(3)}"


def _build_reply_text(iteration: int) -> str:
    return f"{REPLY_TEXT_PREFIX}{iteration:02d}-{secrets.token_hex(3)}"


def _build_report(
    started_at: datetime,
    finished_at: datetime,
    options: WeChatReceiveSpikeOptions,
    environment: dict[str, str | int],
    runs: tuple[WeChatReceiveSpikeIteration, ...],
    setup_error: str | None,
) -> WeChatReceiveSpikeReport:
    success_count = sum(run.succeeded for run in runs)
    success_rate = success_count / options.iterations
    errors: Counter[str] = Counter(run.error_code for run in runs if run.error_code is not None)
    if setup_error is not None:
        errors[setup_error] += 1
    return WeChatReceiveSpikeReport(
        started_at=_utc_text(started_at),
        finished_at=_utc_text(finished_at),
        target_process=options.process_name,
        expected_conversation_hash=_digest(options.expected_conversation),
        expected_conversation_length=len(options.expected_conversation),
        requested_iterations=options.iterations,
        success_count=success_count,
        success_rate=success_rate,
        passed=setup_error is None and success_rate >= PASS_RATE,
        environment=environment,
        error_counts=dict(sorted(errors.items())),
        runs=runs,
        setup_error=setup_error,
    )


def write_report(report: WeChatReceiveSpikeReport, artifact_directory: Path) -> Path:
    report_directory = artifact_directory / "reports"
    report_directory.mkdir(parents=True, exist_ok=True)
    timestamp = report.finished_at.replace("-", "").replace(":", "").replace("T", "-")
    timestamp = timestamp.replace(".", "").replace("Z", "")
    destination = report_directory / f"wechat-receive-spike-{timestamp}.json"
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
    if normalized not in ALLOWED_WECHAT_PROCESSES:
        raise ValueError("WECHAT_PROCESS_NAME is not an allowed WeChat process")
    return normalized


def _normalize(value: str) -> str:
    return unicodedata.normalize("NFKC", value).strip()


def _digest(value: str) -> str:
    return hashlib.sha256(_normalize(value).encode()).hexdigest()


def _utc_text(value: datetime) -> str:
    return value.astimezone(UTC).isoformat().replace("+00:00", "Z")


def main() -> int:
    if sys.platform != "win32":
        print('{"errorCode":"WINDOWS_REQUIRED"}')
        return 2

    try:
        options = load_wechat_receive_spike_options()
    except ValueError:
        print('{"errorCode":"INVALID_SPIKE_CONFIGURATION"}')
        return 2

    from .wechat_source import WeChatUiAMessageSource
    from .windows_backend import PywinautoWindowsBackend

    backend = PywinautoWindowsBackend()
    source = WeChatUiAMessageSource(
        backend,
        process_name=options.process_name,
        ignored_content_prefixes=(REPLY_TEXT_PREFIX,),
    )
    report = asyncio.run(run_wechat_receive_spike(backend, source, options))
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
