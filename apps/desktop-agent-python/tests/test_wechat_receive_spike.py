"""Tests for the WeChat receive/dedupe/reply spike using fake sources and backends."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import pytest

from desktop_agent.uia_inspection import RawUiaControlNode
from desktop_agent.wechat_ingress import MessageDeduplicator, VisibleChatMessage
from desktop_agent.wechat_receive_spike import (
    WeChatReceiveSpikeOptions,
    load_wechat_receive_spike_options,
    run_wechat_receive_spike,
    write_report,
)
from desktop_agent.wechat_spike import ConversationTitleLocator
from desktop_agent.windows_executor import WindowTarget

CONVERSATION = "韩孟航"
TARGET = WindowTarget(handle=1, process_id=2, process_name="weixin", title=CONVERSATION)


class FakeBackend:
    def __init__(self) -> None:
        self.title = CONVERSATION
        self.title_after_send: str | None = None
        self.foreground = True
        self.sent: list[str] = []
        self.observed_text: str | None = None
        self.fail_reply = False
        self.release_count = 0

    def environment_metadata(self) -> dict[str, str | int]:
        return {"os": "test"}

    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget:
        return TARGET

    def activate(self, target: WindowTarget) -> None:
        return None

    def is_foreground(self, target: WindowTarget) -> bool:
        return self.foreground

    def collect_control_tree(
        self, target: WindowTarget, maximum_nodes: int
    ) -> tuple[list[RawUiaControlNode], bool]:
        nodes = [
            RawUiaControlNode(0, "Window", "Mock", "", self.title, True, True),
            RawUiaControlNode(
                1,
                "Text",
                "Mock",
                "current_chat_name_label",
                self.title,
                True,
                True,
            ),
        ]
        if self.observed_text is not None:
            nodes.append(
                RawUiaControlNode(1, "ListItem", "Mock", "", self.observed_text, True, True)
            )
        return nodes, False

    def send_chat_text(self, target: WindowTarget, text: str) -> None:
        self.sent.append(text)
        if not self.fail_reply:
            self.observed_text = text
        if self.title_after_send is not None:
            self.title = self.title_after_send

    def release_inputs(self) -> None:
        self.release_count += 1


class FakeSource:
    def __init__(self) -> None:
        self.messages: list[VisibleChatMessage] = []
        self.poll_count = 0

    async def poll(self) -> list[VisibleChatMessage]:
        self.poll_count += 1
        return list(self.messages)


def options(
    tmp_path: Path,
    *,
    iterations: int = 2,
    confirmed: bool = True,
    receive_timeout: float = 0.05,
    reply_timeout: float = 0.05,
) -> WeChatReceiveSpikeOptions:
    return WeChatReceiveSpikeOptions(
        process_name="weixin",
        expected_conversation=CONVERSATION,
        title_locator=ConversationTitleLocator(
            automation_id="current_chat_name_label",
        ),
        confirmed=confirmed,
        iterations=iterations,
        artifact_directory=tmp_path,
        identity_key=b"x" * 32,
        receive_timeout=receive_timeout,
        reply_timeout=reply_timeout,
    )


def prompt_that_sends(source: FakeSource) -> Callable[[int, str], None]:
    def prompt(iteration: int, probe_text: str) -> None:
        source.messages.append(
            VisibleChatMessage(
                conversation_label=CONVERSATION,
                sender_label=CONVERSATION,
                content=probe_text,
                observed_at=datetime.now(UTC),
                visible_index=len(source.messages),
            )
        )

    return prompt


class AlwaysSeenDeduplicator(MessageDeduplicator):
    def contains(self, message_id: str, now: datetime) -> bool:
        return True


class NeverSeenDeduplicator(MessageDeduplicator):
    def contains(self, message_id: str, now: datetime) -> bool:
        return False


@pytest.mark.asyncio
async def test_receive_spike_succeeds_and_deduplicates(tmp_path: Path) -> None:
    backend = FakeBackend()
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path),
        prompt=prompt_that_sends(source),
        poll_interval=0.001,
    )

    assert report.passed
    assert report.success_count == 2
    assert report.success_rate == 1.0
    assert report.error_counts == {}
    assert all(run.dedupe_suppressed for run in report.runs)
    assert all(run.reply_observed for run in report.runs)
    assert all(run.conversation_stable for run in report.runs)
    assert backend.release_count == 2
    assert len(backend.sent) == 2
    # The second round must recognise the first round's still-visible message.
    assert report.runs[1].stale_suppressed >= 1


@pytest.mark.asyncio
async def test_receive_spike_times_out_when_probe_is_not_sent(tmp_path: Path) -> None:
    backend = FakeBackend()
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, iterations=1, receive_timeout=0.01),
        prompt=lambda _iteration, _probe: None,
        poll_interval=0.001,
    )

    assert not report.passed
    assert report.success_count == 0
    assert report.error_counts == {"MESSAGE_NOT_RECEIVED": 1}
    assert backend.sent == []


@pytest.mark.asyncio
async def test_receive_spike_requires_confirmation(tmp_path: Path) -> None:
    backend = FakeBackend()
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, confirmed=False),
        prompt=prompt_that_sends(source),
    )

    assert report.setup_error == "SPIKE_CONFIRMATION_REQUIRED"
    assert report.success_count == 0
    assert source.poll_count == 0


@pytest.mark.asyncio
async def test_receive_spike_reports_a_changed_conversation(tmp_path: Path) -> None:
    backend = FakeBackend()
    backend.title_after_send = "另一个会话"
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, iterations=1),
        prompt=prompt_that_sends(source),
        poll_interval=0.001,
    )

    assert not report.passed
    assert report.runs[0].error_code == "CONVERSATION_MISMATCH"
    assert report.runs[0].conversation_stable is False


@pytest.mark.asyncio
async def test_receive_spike_reports_a_missing_reply(tmp_path: Path) -> None:
    backend = FakeBackend()
    backend.fail_reply = True
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, iterations=1, reply_timeout=0.01),
        prompt=prompt_that_sends(source),
        poll_interval=0.001,
    )

    assert not report.passed
    assert report.runs[0].error_code == "REPLY_NOT_OBSERVED"
    assert report.runs[0].reply_observed is False


@pytest.mark.asyncio
async def test_receive_spike_rejects_a_previously_seen_probe(tmp_path: Path) -> None:
    backend = FakeBackend()
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, iterations=1),
        prompt=prompt_that_sends(source),
        poll_interval=0.001,
        deduplicator=AlwaysSeenDeduplicator(),
    )

    assert report.runs[0].error_code == "DUPLICATE_BEFORE_REGISTER"


@pytest.mark.asyncio
async def test_receive_spike_detects_a_deduplication_failure(tmp_path: Path) -> None:
    backend = FakeBackend()
    source = FakeSource()

    report = await run_wechat_receive_spike(
        backend,
        source,
        options(tmp_path, iterations=1),
        prompt=prompt_that_sends(source),
        poll_interval=0.001,
        deduplicator=NeverSeenDeduplicator(),
    )

    assert report.runs[0].error_code == "DEDUPLICATION_FAILED"


def test_receive_report_does_not_contain_probe_or_reply_text(tmp_path: Path) -> None:
    import asyncio

    backend = FakeBackend()
    source = FakeSource()

    report = asyncio.run(
        run_wechat_receive_spike(
            backend,
            source,
            options(tmp_path, iterations=1),
            prompt=prompt_that_sends(source),
            poll_interval=0.001,
        )
    )
    serialized = report.to_json()
    probes = [message.content for message in source.messages]
    replies = backend.sent

    assert probes
    assert replies
    for text in [*probes, *replies]:
        assert text not in serialized
    assert "expected_conversation_hash" in serialized
    assert CONVERSATION not in serialized


def test_write_report_creates_a_json_file(tmp_path: Path) -> None:
    import asyncio

    backend = FakeBackend()
    source = FakeSource()
    report = asyncio.run(
        run_wechat_receive_spike(
            backend,
            source,
            options(tmp_path, iterations=1),
            prompt=prompt_that_sends(source),
            poll_interval=0.001,
        )
    )

    destination = write_report(report, tmp_path)

    assert destination.exists()
    assert destination.parent.name == "reports"
    assert destination.read_text(encoding="utf-8").startswith("{")


def test_load_receive_spike_options_from_environment(tmp_path: Path) -> None:
    loaded = load_wechat_receive_spike_options(
        {
            "WECHAT_PROCESS_NAME": "Weixin.exe",
            "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
            "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "current_chat_name_label",
            "WECHAT_SPIKE_CONFIRM": "1",
            "AGENT_IDENTITY_KEY": "00" * 32,
            "AGENT_ARTIFACT_DIR": str(tmp_path),
            "WECHAT_RECV_SPIKE_ITERATIONS": "3",
            "WECHAT_RECV_SPIKE_TIMEOUT_SECONDS": "2.5",
            "WECHAT_RECV_SPIKE_REPLY_TIMEOUT_SECONDS": "1.5",
        }
    )

    assert loaded.process_name == "weixin"
    assert loaded.expected_conversation == CONVERSATION
    assert loaded.iterations == 3
    assert loaded.confirmed
    assert loaded.receive_timeout == 2.5
    assert loaded.reply_timeout == 1.5


@pytest.mark.parametrize(
    ("environment", "message"),
    [
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "x",
            },
            "AGENT_IDENTITY_KEY",
        ),
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "x",
                "AGENT_IDENTITY_KEY": "00" * 4,
            },
            "32 bytes",
        ),
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "x",
                "AGENT_IDENTITY_KEY": "zz" * 32,
            },
            "hex",
        ),
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "AGENT_IDENTITY_KEY": "00" * 32,
            },
            "exactly one",
        ),
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "x",
                "AGENT_IDENTITY_KEY": "00" * 32,
                "WECHAT_RECV_SPIKE_ITERATIONS": "0",
            },
            "between 1 and",
        ),
        (
            {
                "WECHAT_EXPECTED_CONVERSATION": CONVERSATION,
                "WECHAT_SPIKE_TITLE_AUTOMATION_ID": "x",
                "AGENT_IDENTITY_KEY": "00" * 32,
                "WECHAT_RECV_SPIKE_TIMEOUT_SECONDS": "0",
            },
            "positive",
        ),
    ],
)
def test_load_receive_spike_options_rejects_invalid_values(
    environment: dict[str, str], message: str
) -> None:
    with pytest.raises(ValueError, match=message):
        load_wechat_receive_spike_options(environment)
