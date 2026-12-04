"""Tests for the visual WeChat preflight inspection and 20-round receive spike."""

from __future__ import annotations

import io
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from desktop_agent.wechat_ingress import VisibleChatMessage
from desktop_agent.wechat_visual_receive_spike import (
    load_wechat_visual_receive_spike_options,
    run_visual_inspect,
    run_wechat_visual_receive_spike,
    write_inspect_report,
    write_report,
)
from desktop_agent.windows_executor import (
    DesktopActionFailure,
    ElementBounds,
    ScreenPoint,
    WindowTarget,
)


def _render_test_chat_png(*, black_screen: bool = False) -> bytes:
    from PIL import Image, ImageDraw

    if black_screen:
        img = Image.new("RGB", (900, 700), (0, 0, 0))
    else:
        img = Image.new("RGB", (900, 700), (245, 245, 245))
        draw = ImageDraw.Draw(img)
        draw.rectangle((0, 0, 234, 700), fill=(230, 230, 230))
        draw.rectangle((235, 0, 900, 56), fill=(240, 240, 240))
        draw.rectangle((235, 560, 900, 561), fill=(210, 210, 210))
        draw.rectangle((235, 561, 900, 700), fill=(248, 248, 248))
        draw.rectangle((280, 110, 560, 170), fill=(255, 255, 255), outline=(210, 210, 210))
        draw.rectangle((580, 200, 860, 260), fill=(149, 236, 105))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class FakeVisualSpikeBackend:
    def __init__(self, png_bytes: bytes | None = None, *, fail_send: bool = False) -> None:
        self._png_bytes = png_bytes or _render_test_chat_png()
        self._fail_send = fail_send
        self.sent_texts: list[str] = []
        self.sent_at_points: list[tuple[ScreenPoint, str]] = []
        self.released = 0

    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget:
        return WindowTarget(handle=1, process_id=2, process_name=process_name, title="微信")

    def capture_window_png(self, target: WindowTarget) -> bytes:
        return self._png_bytes

    def window_bounds(self, target: WindowTarget) -> ElementBounds:
        return ElementBounds(left=100, top=100, width=900, height=700)

    def activate(self, target: WindowTarget) -> None:
        return None

    def is_foreground(self, target: WindowTarget) -> bool:
        return True

    def send_chat_text(self, target: WindowTarget, text: str) -> None:
        if self._fail_send:
            raise DesktopActionFailure("UI_ELEMENT_NOT_FOUND")
        self.sent_texts.append(text)

    def send_chat_text_at_point(self, target: WindowTarget, point: ScreenPoint, text: str) -> None:
        self.sent_at_points.append((point, text))

    def release_inputs(self) -> None:
        self.released += 1

    def environment_metadata(self) -> dict[str, str | int]:
        return {"os": "Windows-11-test", "screenWidth": 1920, "screenHeight": 1080, "dpi": 96}


class ScriptedVisualSource:
    def __init__(self) -> None:
        self._current_probe = ""

    def emit_probe(self, probe: str) -> None:
        self._current_probe = probe

    async def poll(self) -> list[VisibleChatMessage]:
        if not self._current_probe:
            return []
        return [
            VisibleChatMessage(
                conversation_label="敏感联系人姓名",
                sender_label="敏感联系人姓名",
                content=self._current_probe,
                observed_at=datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
                visible_index=0,
            )
        ]


def test_visual_inspect_reports_usable_and_black_windows(tmp_path: Path) -> None:
    good_backend = FakeVisualSpikeBackend(_render_test_chat_png())
    good = run_visual_inspect(good_backend, clock=lambda: datetime(2026, 12, 4, 6, 0, tzinfo=UTC))
    assert good.window_stats.usable is True
    assert good.message_crop_stats.usable is True
    assert good.layout_mode in {"auto_partial", "auto_dividers"}
    assert len(good.message_region) == 4

    path = write_inspect_report(good, tmp_path)
    assert path.exists()
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["window_stats"]["width"] == 900
    assert data["layout_mode"] == good.layout_mode

    from desktop_agent.wechat_visual_source import NormalizedRegion

    override = run_visual_inspect(
        good_backend,
        message_region=NormalizedRegion(0.25, 0.10, 0.95, 0.80),
    )
    assert override.layout_mode == "override"
    assert override.message_region == (0.25, 0.10, 0.95, 0.80)

    bad_backend = FakeVisualSpikeBackend(_render_test_chat_png(black_screen=True))
    bad = run_visual_inspect(bad_backend)
    assert bad.window_stats.usable is False
    assert bad.message_crop_stats.usable is False


def test_load_visual_receive_spike_options_validates_inputs() -> None:
    base_env = {
        "WECHAT_EXPECTED_CONVERSATION": "测试好友",
        "AGENT_IDENTITY_KEY": "ab" * 32,
        "WECHAT_SPIKE_CONFIRM": "1",
        "WECHAT_VISUAL_REPLY_MODE": "none",
    }
    opts = load_wechat_visual_receive_spike_options(base_env)
    assert opts.confirmed is True
    assert opts.reply_mode == "none"
    assert opts.message_region is None

    auto_opts = load_wechat_visual_receive_spike_options(
        {**base_env, "AGENT_WECHAT_VISUAL_MESSAGE_REGION": "auto"}
    )
    assert auto_opts.message_region is None

    with pytest.raises(ValueError, match="WECHAT_VISUAL_REPLY_MODE"):
        load_wechat_visual_receive_spike_options({**base_env, "WECHAT_VISUAL_REPLY_MODE": "mouse"})

    with pytest.raises(ValueError, match="AGENT_IDENTITY_KEY"):
        load_wechat_visual_receive_spike_options({**base_env, "AGENT_IDENTITY_KEY": "short"})


@pytest.mark.asyncio
async def test_visual_receive_spike_passes_20_rounds_and_redacts_report(tmp_path: Path) -> None:
    backend = FakeVisualSpikeBackend()
    source = ScriptedVisualSource()
    options = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "敏感联系人姓名",
            "AGENT_IDENTITY_KEY": "cd" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "20",
            "WECHAT_VISUAL_REPLY_MODE": "uia",
            "AGENT_ARTIFACT_DIR": str(tmp_path),
        }
    )
    probes: list[str] = []

    def on_prompt(iteration: int, probe_text: str) -> None:
        probes.append(probe_text)
        source.emit_probe(probe_text)

    tick = 0

    def clock() -> datetime:
        nonlocal tick
        tick += 1
        return datetime(2026, 12, 4, 6, 0, tzinfo=UTC) + timedelta(seconds=tick)

    report = await run_wechat_visual_receive_spike(
        backend,
        source,
        options,
        clock=clock,
        prompt=on_prompt,
        poll_interval=0.001,
    )

    assert report.passed is True
    assert report.success_count == 20
    assert len(backend.sent_texts) == 20
    assert backend.released == 20

    report_path = write_report(report, tmp_path)
    raw = report_path.read_text(encoding="utf-8")
    assert "敏感联系人姓名" not in raw
    for probe in probes:
        assert probe not in raw


@pytest.mark.asyncio
async def test_visual_receive_spike_requires_confirmation_and_supports_receive_only() -> None:
    backend = FakeVisualSpikeBackend(fail_send=True)
    source = ScriptedVisualSource()
    unconfirmed = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ef" * 32,
        }
    )
    blocked = await run_wechat_visual_receive_spike(backend, source, unconfirmed)
    assert blocked.passed is False
    assert blocked.setup_error == "SPIKE_CONFIRMATION_REQUIRED"

    receive_only = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ef" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "2",
            "WECHAT_VISUAL_REPLY_MODE": "none",
        }
    )
    report = await run_wechat_visual_receive_spike(
        backend,
        source,
        receive_only,
        prompt=lambda _i, probe: source.emit_probe(probe),
        poll_interval=0.001,
    )
    assert report.passed is True
    assert report.success_count == 2
    assert all(run.reply_sent is False for run in report.runs)


@pytest.mark.asyncio
async def test_visual_receive_spike_tolerates_ocr_whitespace_and_transient_errors() -> None:
    class FlakyOcrSource:
        def __init__(self) -> None:
            self._probe = ""
            self._calls = 0

        def emit_probe(self, probe: str) -> None:
            self._probe = probe
            self._calls = 0

        async def poll(self) -> list[VisibleChatMessage]:
            self._calls += 1
            if self._calls == 1:
                raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
            if self._calls == 2:
                raise DesktopActionFailure("VISION_UNAVAILABLE")
            spaced = self._probe.replace("】", "】 ")
            return [
                VisibleChatMessage(
                    conversation_label="测试",
                    sender_label="测试",
                    content=spaced,
                    observed_at=datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
                    visible_index=0,
                )
            ]

    backend = FakeVisualSpikeBackend()
    source = FlakyOcrSource()
    options = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ab" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "1",
            "WECHAT_VISUAL_REPLY_MODE": "none",
        }
    )

    report = await run_wechat_visual_receive_spike(
        backend,
        source,
        options,
        prompt=lambda _i, probe: source.emit_probe(probe),
        poll_interval=0.001,
    )

    assert report.passed is True
    assert report.success_count == 1
    assert report.runs[0].error_code is None


@pytest.mark.asyncio
async def test_visual_receive_spike_trace_logs_to_stderr_only(
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    class UnmatchedThenMatchedSource:
        def __init__(self) -> None:
            self._probe = ""
            self._calls = 0

        def emit_probe(self, probe: str) -> None:
            self._probe = probe
            self._calls = 0

        async def poll(self) -> list[VisibleChatMessage]:
            self._calls += 1
            text = "UNMATCHED_TRACE_TEXT" if self._calls == 1 else self._probe
            return [
                VisibleChatMessage(
                    conversation_label="测试",
                    sender_label="测试",
                    content=text,
                    observed_at=datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
                    visible_index=0,
                )
            ]

    options = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ab" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "1",
            "WECHAT_VISUAL_REPLY_MODE": "none",
            "WECHAT_VISUAL_SPIKE_TRACE": "1",
            "AGENT_ARTIFACT_DIR": str(tmp_path),
        }
    )
    assert options.trace is True

    source = UnmatchedThenMatchedSource()
    report = await run_wechat_visual_receive_spike(
        FakeVisualSpikeBackend(),
        source,
        options,
        prompt=lambda _i, probe: source.emit_probe(probe),
        poll_interval=0.001,
    )
    assert report.passed is True
    captured = capsys.readouterr()
    assert "UNMATCHED_TRACE_TEXT" in captured.err
    report_path = write_report(report, tmp_path)
    assert "UNMATCHED_TRACE_TEXT" not in report_path.read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_visual_receive_spike_supports_visual_and_auto_reply_modes() -> None:
    backend = FakeVisualSpikeBackend(fail_send=True)
    source = ScriptedVisualSource()
    visual_opts = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ab" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "1",
            "WECHAT_VISUAL_REPLY_MODE": "visual",
        }
    )
    report = await run_wechat_visual_receive_spike(
        backend,
        source,
        visual_opts,
        prompt=lambda _i, probe: source.emit_probe(probe),
        poll_interval=0.001,
    )
    assert report.passed is True
    assert report.runs[0].reply_sent is True
    assert len(backend.sent_at_points) == 1

    auto_opts = load_wechat_visual_receive_spike_options(
        {
            "WECHAT_EXPECTED_CONVERSATION": "测试",
            "AGENT_IDENTITY_KEY": "ab" * 32,
            "WECHAT_SPIKE_CONFIRM": "1",
            "WECHAT_RECV_SPIKE_ITERATIONS": "1",
            "WECHAT_VISUAL_REPLY_MODE": "auto",
        }
    )
    auto_report = await run_wechat_visual_receive_spike(
        backend,
        source,
        auto_opts,
        prompt=lambda _i, probe: source.emit_probe(probe),
        poll_interval=0.001,
    )
    assert auto_report.passed is True
    assert len(backend.sent_at_points) == 2
