"""Tests for screenshot + AI-vision WeChat message ingestion."""

from __future__ import annotations

import io
import json
import threading
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import pytest

from desktop_agent.wechat_ingress import (
    IdentityHasher,
    MessageDeduplicator,
    WeChatMessageEncoder,
    WeChatMessagePump,
)
from desktop_agent.wechat_visual_source import (
    DEFAULT_MESSAGE_REGION,
    ControlServerVisualExtractor,
    DetectedChatLayout,
    ExtractedVisualMessage,
    NormalizedRegion,
    PillowImageProcessor,
    VisualChatExtraction,
    VisualWeChatReplyHelper,
    WeChatVisualMessageSource,
    compute_composer_click_point,
    extract_new_peer_messages,
    frame_changed,
    parse_normalized_region,
    parse_optional_message_region,
    parse_visual_extraction_json,
    validate_loopback_http_url,
)
from desktop_agent.windows_executor import (
    DesktopActionFailure,
    ElementBounds,
    WindowTarget,
)


def _render_synthetic_wechat_png(
    *,
    width: int = 900,
    height: int = 700,
    include_second_bubble: bool = False,
    black_screen: bool = False,
) -> bytes:
    from PIL import Image, ImageDraw

    if black_screen:
        img = Image.new("RGB", (width, height), (0, 0, 0))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return buf.getvalue()

    img = Image.new("RGB", (width, height), (245, 245, 245))
    draw = ImageDraw.Draw(img)
    # Left sidebar and header bar matching desktop WeChat layout.
    draw.rectangle((0, 0, round(width * 0.26), height), fill=(230, 230, 230))
    draw.rectangle((round(width * 0.26), 0, width, round(height * 0.08)), fill=(240, 240, 240))
    # Left-aligned peer bubble (white) and right-aligned self bubble (green).
    draw.rectangle((280, 110, 560, 170), fill=(255, 255, 255), outline=(210, 210, 210))
    draw.rectangle((580, 200, 860, 260), fill=(149, 236, 105))
    if include_second_bubble:
        draw.rectangle((280, 290, 620, 360), fill=(255, 255, 255), outline=(40, 40, 40))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


class FakeVisualBackend:
    def __init__(self, frames: list[bytes], title: str = "微信") -> None:
        self._frames = list(frames)
        self._title = title
        self.calls = 0

    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget:
        return WindowTarget(
            handle=101,
            process_id=202,
            process_name=process_name.casefold(),
            title=self._title,
        )

    def capture_window_png(self, target: WindowTarget) -> bytes:
        index = min(self.calls, len(self._frames) - 1)
        self.calls += 1
        return self._frames[index]


class FakeVisualExtractor:
    def __init__(self, responses: list[VisualChatExtraction | Exception]) -> None:
        self._responses = list(responses)
        self.calls = 0
        self.last_title_png: bytes | None = None

    async def extract(
        self,
        *,
        message_png: bytes,
        title_png: bytes | None = None,
    ) -> VisualChatExtraction:
        self.calls += 1
        self.last_title_png = title_png
        item = self._responses[min(self.calls - 1, len(self._responses) - 1)]
        if isinstance(item, Exception):
            raise item
        return item


def test_normalized_region_validation_and_pixel_conversion() -> None:
    region = parse_normalized_region("0.25, 0.10, 0.95, 0.80")
    assert region.to_pixel_box(1000, 500) == (250, 50, 950, 400)

    with pytest.raises(ValueError, match="four"):
        parse_normalized_region("0.1,0.2,0.3")
    with pytest.raises(ValueError, match="numbers"):
        parse_normalized_region("0.1,bad,0.3,0.4")
    with pytest.raises(ValueError, match="greater than left"):
        NormalizedRegion(0.5, 0.1, 0.5, 0.9)
    with pytest.raises(ValueError, match="between 0.0 and 1.0"):
        NormalizedRegion(-0.1, 0.1, 0.5, 0.9)


def test_loopback_url_validation() -> None:
    assert validate_loopback_http_url("http://127.0.0.1:7070/") == "http://127.0.0.1:7070"
    with pytest.raises(ValueError, match="http or https"):
        validate_loopback_http_url("ws://127.0.0.1:7070")
    with pytest.raises(ValueError, match="loopback"):
        validate_loopback_http_url("http://192.168.1.10:7070")
    with pytest.raises(ValueError, match="credentials"):
        validate_loopback_http_url("http://user:pass@127.0.0.1:7070")


def test_pillow_processor_inspects_crops_and_detects_frame_changes() -> None:
    processor = PillowImageProcessor()
    blank = _render_synthetic_wechat_png(black_screen=True)
    frame_a = _render_synthetic_wechat_png(include_second_bubble=False)
    frame_b = _render_synthetic_wechat_png(include_second_bubble=True)

    blank_stats = processor.inspect_png(blank)
    assert blank_stats.usable is False
    assert blank_stats.non_black_ratio == 0.0

    ok_stats = processor.inspect_png(frame_a)
    assert ok_stats.usable is True
    assert ok_stats.width == 900
    assert ok_stats.height == 700

    assert DEFAULT_MESSAGE_REGION.bottom == 0.88
    cropped_a = processor.crop_and_resize(frame_a, DEFAULT_MESSAGE_REGION)
    cropped_b = processor.crop_and_resize(frame_b, DEFAULT_MESSAGE_REGION)
    sig_a = processor.compute_frame_signature(cropped_a)
    sig_b = processor.compute_frame_signature(cropped_b)

    assert frame_changed(None, sig_a) is True
    assert frame_changed(sig_a, sig_a) is False
    assert frame_changed(sig_a, sig_b) is True


@pytest.mark.asyncio
async def test_visual_source_skips_unchanged_frames_and_filters_self_bubbles() -> None:
    frame_a = _render_synthetic_wechat_png(include_second_bubble=False)
    frame_b = _render_synthetic_wechat_png(include_second_bubble=True)
    backend = FakeVisualBackend([frame_a, frame_a, frame_b])
    extractor = FakeVisualExtractor(
        [
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(
                    ExtractedVisualMessage("peer", "#助手 问AI：今天天气", 0),
                    ExtractedVisualMessage("self", "【HOS-ACK】已发送", 1),
                    ExtractedVisualMessage("peer", "14:20", 2),
                    ExtractedVisualMessage("peer", "【HOS-VACK】忽略", 3),
                ),
            ),
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(
                    ExtractedVisualMessage("peer", "#助手 问AI：今天天气", 0),
                    ExtractedVisualMessage("peer", "#助手 搜 300 元以内的无线鼠标", 1),
                ),
            ),
        ]
    )
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        ignored_content_prefixes=("【HOS-VACK】",),
        clock=lambda: datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
    )

    first = await source.poll()
    assert [msg.content for msg in first] == ["#助手 问AI：今天天气"]
    assert first[0].conversation_label == "测试好友"
    assert extractor.calls == 1
    assert extractor.last_title_png is not None

    # Second poll with identical pixels skips extractor completely.
    second = await source.poll()
    assert second == ()
    assert extractor.calls == 1

    # Third poll with new bubble runs extractor again.
    third = await source.poll()
    assert [msg.content for msg in third] == [
        "#助手 问AI：今天天气",
        "#助手 搜 300 元以内的无线鼠标",
    ]
    assert extractor.calls == 2


@pytest.mark.asyncio
async def test_visual_source_fails_closed_on_blank_frame_and_retries_after_extract_error() -> None:
    blank = _render_synthetic_wechat_png(black_screen=True)
    frame_a = _render_synthetic_wechat_png()
    backend = FakeVisualBackend([blank, frame_a, frame_a])
    extractor = FakeVisualExtractor(
        [
            DesktopActionFailure("VISION_UNAVAILABLE"),
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(ExtractedVisualMessage("peer", "#助手 问AI：重试成功", 0),),
            ),
        ]
    )
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        expected_conversation="固定会话",
    )

    with pytest.raises(DesktopActionFailure, match="CAPTURE_IMAGE_BLANK"):
        await source.poll()
    assert extractor.calls == 0

    with pytest.raises(DesktopActionFailure, match="VISION_UNAVAILABLE"):
        await source.poll()
    assert extractor.calls == 1

    # Since extraction failed, the frame gate did not advance and retries on the same frame.
    retried = await source.poll()
    assert [msg.content for msg in retried] == ["#助手 问AI：重试成功"]
    assert retried[0].conversation_label == "固定会话"
    assert extractor.calls == 2
    # When expected_conversation is fixed, title crop is skipped.
    assert extractor.last_title_png is None


@pytest.mark.asyncio
async def test_control_server_visual_extractor_roundtrip_and_error_mapping() -> None:
    received_bodies: list[dict[str, Any]] = []
    next_status = 200
    next_payload: dict[str, Any] = {
        "completionTokens": 10,
        "conversationTitle": "好友A",
        "messages": [
            {"positionIndex": 0, "senderRole": "peer", "text": "#助手 搜 鼠标"},
            {"positionIndex": 1, "senderRole": "self", "text": "收到"},
        ],
        "model": "qwen-vl-plus",
        "promptTokens": 40,
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            received_bodies.append(json.loads(raw))
            body = json.dumps(next_payload).encode("utf-8")
            self.send_response(next_status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        extractor = ControlServerVisualExtractor(f"http://127.0.0.1:{server.server_port}")
        result = await extractor.extract(message_png=b"png-msg", title_png=b"png-title")
        assert result.conversation_title == "好友A"
        assert [m.text for m in result.messages] == ["#助手 搜 鼠标", "收到"]
        assert received_bodies[0]["mimeType"] == "image/png"
        assert "titleImageBase64" in received_bodies[0]

        next_status = 503
        next_payload = {"code": "VISION_NOT_CONFIGURED", "message": "not configured"}
        with pytest.raises(DesktopActionFailure, match="VISION_NOT_CONFIGURED"):
            await extractor.extract(message_png=b"png-msg")
    finally:
        server.shutdown()
        server.server_close()


def test_parse_visual_extraction_json_rejects_malformed_payloads() -> None:
    with pytest.raises(DesktopActionFailure, match="VISION_EXTRACTION_INVALID"):
        parse_visual_extraction_json("not-json")
    with pytest.raises(DesktopActionFailure, match="VISION_EXTRACTION_INVALID"):
        parse_visual_extraction_json(
            '{"messages":[{"senderRole":"bot","text":"x","positionIndex":0}]}'
        )
    with pytest.raises(DesktopActionFailure, match="VISION_EXTRACTION_INVALID"):
        parse_visual_extraction_json(
            '{"messages":[{"senderRole":"peer","text":"x","positionIndex":-1}]}'
        )


def _render_layout_wechat_png(
    width: int,
    height: int,
    *,
    sidebar_ratio: float | None,
    header_ratio: float,
    composer_ratio: float,
    dark_mode: bool = False,
    divider_px: int = 1,
) -> bytes:
    from PIL import Image, ImageDraw

    if dark_mode:
        rail_bg = (30, 30, 30)
        sidebar_bg = (38, 38, 38)
        chat_bg = (25, 25, 25)
        header_bg = (25, 25, 25)
        composer_bg = (30, 30, 30)
        divider_color = (54, 54, 54)
        peer_bg = (44, 44, 44)
        self_bg = (62, 180, 100)
    else:
        rail_bg = (46, 46, 46)
        sidebar_bg = (242, 242, 242)
        chat_bg = (245, 245, 245)
        header_bg = (245, 245, 245)
        composer_bg = (248, 248, 248)
        divider_color = (224, 224, 224)
        peer_bg = (255, 255, 255)
        self_bg = (149, 236, 105)

    img = Image.new("RGB", (width, height), chat_bg)
    draw = ImageDraw.Draw(img)

    chat_left = 0
    if sidebar_ratio is not None:
        rail_w = max(36, round(width * 0.05))
        chat_left = round(width * sidebar_ratio)
        draw.rectangle((0, 0, rail_w, height), fill=rail_bg)
        draw.rectangle((rail_w, 0, chat_left, height), fill=sidebar_bg)
        draw.rectangle((chat_left, 0, chat_left + divider_px - 1, height), fill=divider_color)

    header_y = round(height * header_ratio)
    composer_y = round(height * composer_ratio)
    draw.rectangle((chat_left + divider_px, 0, width, header_y), fill=header_bg)
    draw.rectangle(
        (chat_left + divider_px, header_y, width, header_y + divider_px - 1),
        fill=divider_color,
    )
    draw.rectangle((chat_left + divider_px, composer_y, width, height), fill=composer_bg)
    draw.rectangle(
        (chat_left + divider_px, composer_y, width, composer_y + divider_px - 1),
        fill=divider_color,
    )

    pane_w = width - chat_left
    msg_h = max(32, composer_y - header_y)
    draw.rectangle(
        (
            chat_left + round(pane_w * 0.06),
            header_y + round(msg_h * 0.12),
            chat_left + round(pane_w * 0.56),
            header_y + round(msg_h * 0.28),
        ),
        fill=peer_bg,
    )
    draw.rectangle(
        (
            chat_left + round(pane_w * 0.44),
            header_y + round(msg_h * 0.42),
            chat_left + round(pane_w * 0.90),
            header_y + round(msg_h * 0.58),
        ),
        fill=self_bg,
    )

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_parse_optional_message_region_supports_auto_and_override() -> None:
    assert parse_optional_message_region(None) is None
    assert parse_optional_message_region("  ") is None
    assert parse_optional_message_region("auto") is None
    assert parse_optional_message_region("AUTO") is None
    assert parse_optional_message_region("0.20,0.08,0.98,0.85") == NormalizedRegion(
        0.20, 0.08, 0.98, 0.85
    )


@pytest.mark.parametrize(
    ("width", "height", "sidebar_ratio", "header_ratio", "composer_ratio", "dark_mode", "divider"),
    [
        (1200, 800, 0.25, 0.08, 0.78, False, 1),
        (2560, 1520, 0.18, 0.045, 0.87, False, 2),
        (1000, 900, 0.38, 0.07, 0.62, True, 1),
    ],
)
def test_detect_chat_layout_adapts_across_sizes_splitters_and_themes(
    width: int,
    height: int,
    sidebar_ratio: float,
    header_ratio: float,
    composer_ratio: float,
    dark_mode: bool,
    divider: int,
) -> None:
    processor = PillowImageProcessor()
    png = _render_layout_wechat_png(
        width,
        height,
        sidebar_ratio=sidebar_ratio,
        header_ratio=header_ratio,
        composer_ratio=composer_ratio,
        dark_mode=dark_mode,
        divider_px=divider,
    )
    layout = processor.detect_chat_layout(png)
    assert layout.detection_mode == "auto_dividers"
    assert layout.detected_left is True
    assert layout.detected_top is True
    assert layout.detected_bottom is True
    assert abs(layout.message_region.left - sidebar_ratio) <= 0.02
    assert abs(layout.message_region.top - header_ratio) <= 0.02
    assert abs(layout.message_region.bottom - composer_ratio) <= 0.02


def test_detect_chat_layout_handles_standalone_window_and_tiny_fallback() -> None:
    processor = PillowImageProcessor()
    standalone = _render_layout_wechat_png(
        640,
        720,
        sidebar_ratio=None,
        header_ratio=0.09,
        composer_ratio=0.76,
    )
    layout = processor.detect_chat_layout(standalone)
    assert layout.detected_left is False
    assert layout.detected_top is True
    assert layout.detected_bottom is True
    assert layout.message_region.left <= 0.02
    assert abs(layout.message_region.top - 0.09) <= 0.02
    assert abs(layout.message_region.bottom - 0.76) <= 0.02

    from PIL import Image

    tiny = Image.new("RGB", (32, 32), (240, 240, 240))
    tiny_buf = io.BytesIO()
    tiny.save(tiny_buf, format="PNG")
    fallback = processor.detect_chat_layout(tiny_buf.getvalue())
    assert fallback.detection_mode == "fallback"
    assert fallback.message_region == DEFAULT_MESSAGE_REGION


@pytest.mark.asyncio
async def test_visual_source_readapts_automatically_when_window_resizes() -> None:
    frame_small = _render_layout_wechat_png(
        1000,
        700,
        sidebar_ratio=0.30,
        header_ratio=0.09,
        composer_ratio=0.75,
    )
    frame_large = _render_layout_wechat_png(
        1600,
        1200,
        sidebar_ratio=0.20,
        header_ratio=0.05,
        composer_ratio=0.87,
    )
    backend = FakeVisualBackend([frame_small, frame_large])
    extractor = FakeVisualExtractor(
        [
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(ExtractedVisualMessage("peer", "第一条小窗口消息", 0),),
            ),
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(ExtractedVisualMessage("peer", "第二条大窗口消息", 0),),
            ),
        ]
    )
    source = WeChatVisualMessageSource(backend, extractor)

    first = await source.poll()
    assert [m.content for m in first] == ["第一条小窗口消息"]
    assert source.last_message_region is not None
    assert abs(source.last_message_region.bottom - 0.75) <= 0.02

    second = await source.poll()
    assert [m.content for m in second] == ["第二条大窗口消息"]
    assert source.last_message_region is not None
    assert abs(source.last_message_region.left - 0.20) <= 0.02
    assert abs(source.last_message_region.bottom - 0.87) <= 0.02
    assert extractor.calls == 2


@pytest.mark.asyncio
async def test_visual_source_feeds_wechat_message_pump_and_deduplicates() -> None:
    import asyncio

    frame = _render_synthetic_wechat_png()
    backend = FakeVisualBackend([frame, frame])
    extractor = FakeVisualExtractor(
        [
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(
                    ExtractedVisualMessage("peer", "#助手 问AI：什么是零信任", 0),
                    ExtractedVisualMessage("self", "我自己的历史回复", 1),
                ),
            )
        ]
    )
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        clock=lambda: datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
    )
    encoder = WeChatMessageEncoder(IdentityHasher(b"k" * 32))
    pump = WeChatMessagePump(
        source,
        encoder,
        deduplicator=MessageDeduplicator(),
        poll_interval=0.01,
    )
    published: list[str] = []
    stop_event = asyncio.Event()

    async def publish(message: Any) -> None:
        published.append(message.payload.content)
        stop_event.set()

    await pump.run(publish, stop_event)
    assert published == ["#助手 问AI：什么是零信任"]


def test_extract_new_peer_messages_handles_scroll_repeats_and_wobble() -> None:
    def msgs(*texts: str) -> list[ExtractedVisualMessage]:
        return [ExtractedVisualMessage("peer", text, index) for index, text in enumerate(texts)]

    # Scroll up with no new peer message: overlap is entire viewport -> [].
    assert extract_new_peer_messages(["旧问题1", "旧问题2"], msgs("旧问题2")) == []
    # Scroll up with 1 new message after overlap: returns only trailing new message.
    assert [
        m.text
        for m in extract_new_peer_messages(["旧问题1", "旧问题2"], msgs("旧问题2", "新问题3"))
    ] == ["新问题3"]
    # Intentional duplicate message sent right after identical question -> emits 1 new copy!
    assert [
        m.text
        for m in extract_new_peer_messages(
            ["旧问题1", "重复问题"], msgs("旧问题1", "重复问题", "重复问题")
        )
    ] == ["重复问题"]
    # OCR slight drift on older line, bottom anchor matches -> emits trailing new question.
    assert [
        m.text
        for m in extract_new_peer_messages(
            ["旧问题1", "基准问题"], msgs("旧问题 1 模糊", "基准问题", "最新问题")
        )
    ] == ["最新问题"]


@pytest.mark.asyncio
async def test_visual_source_incremental_skips_initial_and_ignores_scroll_shifts() -> None:
    frame_1 = _render_layout_wechat_png(
        1000, 800, sidebar_ratio=0.3, header_ratio=0.08, composer_ratio=0.80
    )
    frame_2 = _render_layout_wechat_png(
        1000, 800, sidebar_ratio=0.3, header_ratio=0.08, composer_ratio=0.79
    )
    frame_3 = _render_layout_wechat_png(
        1000, 800, sidebar_ratio=0.3, header_ratio=0.08, composer_ratio=0.81
    )
    backend = FakeVisualBackend([frame_1, frame_2, frame_3])
    extractor = FakeVisualExtractor(
        [
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(ExtractedVisualMessage("peer", "#助手 问AI：启动前旧消息", 0),),
            ),
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(
                    ExtractedVisualMessage("peer", "#助手 问AI：启动前旧消息", 0),
                    ExtractedVisualMessage("peer", "#助手 问AI：真正的新指令", 1),
                ),
            ),
            # Reply scrolled old baseline off top; only the already-seen instruction remains.
            VisualChatExtraction(
                conversation_title="测试好友",
                messages=(
                    ExtractedVisualMessage("peer", "#助手 问AI：真正的新指令", 0),
                    ExtractedVisualMessage("self", "任务 ABCD1234 已完成\n回复内容", 1),
                ),
            ),
        ]
    )
    source = WeChatVisualMessageSource(
        backend,
        extractor,
        incremental_only=True,
        skip_initial_messages=True,
        clock=lambda: datetime(2026, 12, 4, 6, 0, tzinfo=UTC),
    )

    assert await source.poll() == ()
    second = await source.poll()
    assert [msg.content for msg in second] == ["#助手 问AI：真正的新指令"]
    assert second[0].source_message_id is not None
    assert second[0].source_message_id.startswith("visual-")
    assert second[0].source_message_id.endswith("-seq-1")
    assert await source.poll() == ()


@pytest.mark.asyncio
async def test_visual_source_generates_distinct_ids_across_restarts() -> None:
    frame_a = _render_synthetic_wechat_png(include_second_bubble=False)
    frame_b = _render_synthetic_wechat_png(include_second_bubble=True)
    hasher = IdentityHasher(b"b" * 32)
    observed = datetime(2026, 12, 4, 6, 0, tzinfo=UTC)

    async def _run_once() -> str:
        backend = FakeVisualBackend([frame_a, frame_b])
        extractor = FakeVisualExtractor(
            [
                VisualChatExtraction(
                    conversation_title="测试好友",
                    messages=(ExtractedVisualMessage("peer", "#助手 问AI：旧消息", 0),),
                ),
                VisualChatExtraction(
                    conversation_title="测试好友",
                    messages=(
                        ExtractedVisualMessage("peer", "#助手 问AI：旧消息", 0),
                        ExtractedVisualMessage("peer", "#助手 搜索 300元以内的无线鼠标，选3款", 1),
                    ),
                ),
            ]
        )
        source = WeChatVisualMessageSource(
            backend,
            extractor,
            incremental_only=True,
            skip_initial_messages=True,
            clock=lambda: observed,
        )
        assert await source.poll() == ()
        emitted = await source.poll()
        assert len(emitted) == 1
        return hasher.message_fingerprint(emitted[0])

    first_run_fp = await _run_once()
    second_run_fp = await _run_once()
    assert first_run_fp != second_run_fp


def test_visual_reply_helper_verifies_title_and_computes_composer_point() -> None:
    class FakeSyncExtractor:
        def __init__(self, title: str | None) -> None:
            self._title = title

        def extract_sync(
            self,
            *,
            message_png: bytes,
            title_png: bytes | None = None,
        ) -> VisualChatExtraction:
            assert title_png is not None
            return VisualChatExtraction(conversation_title=self._title, messages=())

    png = _render_layout_wechat_png(
        1000, 800, sidebar_ratio=0.30, header_ratio=0.08, composer_ratio=0.82
    )
    helper = VisualWeChatReplyHelper(FakeSyncExtractor("专用测试好友"))
    title, layout = helper.inspect_and_read_title(png)
    assert title == "专用测试好友"
    assert layout.detected_bottom is True

    point = helper.composer_click_point(ElementBounds(100, 200, 1000, 800), layout)
    assert ElementBounds(400, 856, 690, 144).contains(point)
    assert 740 <= point.x <= 760
    assert 910 <= point.y <= 930

    missing_title = VisualWeChatReplyHelper(FakeSyncExtractor(None))
    with pytest.raises(DesktopActionFailure, match="CONVERSATION_TITLE_NOT_FOUND"):
        missing_title.inspect_and_read_title(png)

    no_bottom_layout = DetectedChatLayout(
        message_region=DEFAULT_MESSAGE_REGION,
        title_region=NormalizedRegion(0.27, 0.01, 0.85, 0.08),
        detection_mode="auto_partial",
        detected_left=True,
        detected_top=True,
        detected_bottom=False,
    )
    with pytest.raises(DesktopActionFailure, match="CHAT_INPUT_NOT_FOUND"):
        compute_composer_click_point(ElementBounds(0, 0, 1000, 800), no_bottom_layout)


def test_detect_chat_layout_ignores_wide_bubble_edges_above_composer() -> None:
    from PIL import Image, ImageDraw

    width, height = 1000, 800
    chat_left = 360
    header_y = round(height * 0.08)
    composer_y = round(height * 0.88)

    img = Image.new("RGB", (width, height), (245, 245, 245))
    draw = ImageDraw.Draw(img)
    draw.rectangle((0, 0, chat_left, height), fill=(238, 238, 238))
    draw.rectangle((chat_left, 0, chat_left + 1, height), fill=(220, 220, 220))
    draw.rectangle((chat_left + 2, header_y, width, header_y + 1), fill=(220, 220, 220))
    # Wide 78% green reply bubble near y=0.58 that previously fooled the 72% threshold.
    pane_w = width - chat_left
    draw.rectangle(
        (
            chat_left + round(pane_w * 0.08),
            round(height * 0.50),
            chat_left + round(pane_w * 0.86),
            round(height * 0.62),
        ),
        fill=(149, 236, 105),
    )
    draw.rectangle((chat_left + 2, composer_y, width, height), fill=(250, 250, 250))
    draw.rectangle((chat_left + 2, composer_y, width, composer_y + 1), fill=(215, 215, 215))

    buf = io.BytesIO()
    img.save(buf, format="PNG")
    layout = PillowImageProcessor().detect_chat_layout(buf.getvalue())

    assert layout.detection_mode == "auto_dividers"
    assert layout.detected_bottom is True
    assert 0.86 <= layout.message_region.bottom <= 0.90
