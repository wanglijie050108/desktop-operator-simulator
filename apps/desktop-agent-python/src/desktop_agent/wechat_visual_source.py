"""Screenshot + multimodal-vision WeChat message source.

When a WeChat 4.x build withholds its UIA tree (returning only empty Qt shell nodes),
this module captures bounded window-relative screenshots of the open chat window in
memory, gates unchanged frames with a fast grayscale pixel-diff check, and delegates
bubble transcription (left/peer vs right/self) to the Control Server's vision endpoint.

Privacy and ownership boundaries:
* No LLM keys or prompts live in the Python Desktop Agent (ADR-010 D2).
* Raw chat screenshots stay in memory and are never persisted to disk here.
* Only left-aligned ``peer`` messages become ``VisibleChatMessage`` entries; ``self``
  bubbles are ignored so the agent never ingests its own replies.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import re
import unicodedata
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit
from uuid import uuid4

from .wechat_ingress import (
    MAXIMUM_LABEL_LENGTH,
    MAXIMUM_MESSAGE_LENGTH,
    VisibleChatMessage,
)
from .windows_executor import DesktopActionFailure, ElementBounds, ScreenPoint, WindowTarget

DEFAULT_WECHAT_PROCESS = "Weixin.exe"
MAXIMUM_VISIBLE_MESSAGES = 50

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
DEFAULT_IMAGE_MAX_WIDTH = 1_600
MINIMUM_USABLE_WIDTH = 64
MINIMUM_USABLE_HEIGHT = 64
MINIMUM_NON_BLACK_RATIO = 0.05
MINIMUM_UNIQUE_SAMPLES = 3
SIGNATURE_GRID_SIZE = 32
_NOISE_TEXT_PATTERN = re.compile(
    r"^(?:\d{1,2}:\d{2}(?::\d{2})?|昨天|今天|星期[一二三四五六日天]|"
    r"\d{4}年\d{1,2}月\d{1,2}日)$"
)


@dataclass(frozen=True, slots=True)
class NormalizedRegion:
    """Window-relative bounding box using normalized ``[0.0, 1.0]`` ratios."""

    left: float
    top: float
    right: float
    bottom: float

    def __post_init__(self) -> None:
        for name, value in (
            ("left", self.left),
            ("top", self.top),
            ("right", self.right),
            ("bottom", self.bottom),
        ):
            if not 0.0 <= value <= 1.0:
                raise ValueError(f"Region {name} must be between 0.0 and 1.0")
        if self.right <= self.left:
            raise ValueError("Region right must be greater than left")
        if self.bottom <= self.top:
            raise ValueError("Region bottom must be greater than top")

    def to_pixel_box(self, width: int, height: int) -> tuple[int, int, int, int]:
        if width < 1 or height < 1:
            raise ValueError("Image dimensions must be positive")
        left_px = max(0, min(width - 1, round(self.left * width)))
        top_px = max(0, min(height - 1, round(self.top * height)))
        right_px = max(left_px + 1, min(width, round(self.right * width)))
        bottom_px = max(top_px + 1, min(height, round(self.bottom * height)))
        return (left_px, top_px, right_px, bottom_px)


# Standard WeChat 4.x fallback layout used only when dynamic structural detection
# cannot find window splitters or as explicit reference bounds.
DEFAULT_MESSAGE_REGION = NormalizedRegion(0.27, 0.08, 0.99, 0.88)
DEFAULT_TITLE_REGION = NormalizedRegion(0.27, 0.01, 0.85, 0.08)


@dataclass(frozen=True, slots=True)
class DetectedChatLayout:
    """Window-relative message and title bounds detected from a WeChat screenshot."""

    message_region: NormalizedRegion
    title_region: NormalizedRegion
    detection_mode: Literal["auto_dividers", "auto_partial", "fallback"]
    detected_left: bool
    detected_top: bool
    detected_bottom: bool


def parse_normalized_region(raw: str) -> NormalizedRegion:
    parts = [part.strip() for part in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("Region must have four comma-separated numbers: left,top,right,bottom")
    try:
        left, top, right, bottom = (float(part) for part in parts)
    except ValueError as error:
        raise ValueError("Region coordinates must be numbers") from error
    return NormalizedRegion(left=left, top=top, right=right, bottom=bottom)


def parse_optional_message_region(raw: str | None) -> NormalizedRegion | None:
    """Parse ``auto``/blank as dynamic layout detection, or explicit ``left,top,right,bottom``."""

    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped or stripped.lower() == "auto":
        return None
    return parse_normalized_region(stripped)


def _region_shifted(
    previous: NormalizedRegion,
    current: NormalizedRegion,
    *,
    tolerance: float = 0.01,
) -> bool:
    return (
        abs(previous.left - current.left) > tolerance
        or abs(previous.top - current.top) > tolerance
        or abs(previous.right - current.right) > tolerance
        or abs(previous.bottom - current.bottom) > tolerance
    )


@dataclass(frozen=True, slots=True)
class ImageFrameStats:
    width: int
    height: int
    non_black_ratio: float
    unique_samples: int
    usable: bool


@dataclass(frozen=True, slots=True)
class ExtractedVisualMessage:
    sender_role: Literal["peer", "self"]
    text: str
    position_index: int


@dataclass(frozen=True, slots=True)
class VisualChatExtraction:
    conversation_title: str | None
    messages: tuple[ExtractedVisualMessage, ...]
    model: str = "vision"


class ChatWindowCaptureBackend(Protocol):
    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget: ...

    def capture_window_png(self, target: WindowTarget) -> bytes: ...


class ImageRegionProcessor(Protocol):
    def inspect_png(self, png_bytes: bytes) -> ImageFrameStats: ...

    def detect_chat_layout(self, png_bytes: bytes) -> DetectedChatLayout: ...

    def crop_and_resize(
        self,
        png_bytes: bytes,
        region: NormalizedRegion,
        *,
        max_width: int = DEFAULT_IMAGE_MAX_WIDTH,
    ) -> bytes: ...

    def compute_frame_signature(self, png_bytes: bytes) -> bytes: ...


class VisualChatExtractor(Protocol):
    async def extract(
        self,
        *,
        message_png: bytes,
        title_png: bytes | None = None,
    ) -> VisualChatExtraction: ...


def _middle_span(values: Sequence[int]) -> int:
    sorted_vals = sorted(values)
    n = len(sorted_vals)
    lo = int(0.15 * n)
    hi = min(n - 1, int(0.85 * n))
    return sorted_vals[hi] - sorted_vals[lo]


def _same_sign_contrast(
    diffs: Sequence[int], *, min_abs: int, min_fraction: float
) -> tuple[bool, int]:
    n = len(diffs)
    if n == 0:
        return (False, 0)
    pos = sum(1 for d in diffs if d >= min_abs)
    neg = sum(1 for d in diffs if d <= -min_abs)
    med = sorted(abs(d) for d in diffs)[n // 2]
    ok = (max(pos, neg) / n) >= min_fraction and med >= min_abs
    return (ok, med)


def _is_uniform_divider_or_step(
    vals: Sequence[int],
    side_a: Sequence[int],
    side_b: Sequence[int],
    *,
    min_fraction: float = 0.72,
    step_min_fraction: float = 0.75,
) -> bool:
    """Return True if samples form a 1-2px divider line or two-panel background step."""

    n = len(vals)
    if n < 8:
        return False

    span = _middle_span(vals)
    if span <= 6:
        diffs_a = [v - a for v, a in zip(vals, side_a, strict=True)]
        diffs_b = [v - b for v, b in zip(vals, side_b, strict=True)]
        ok_a, med_a = _same_sign_contrast(diffs_a, min_abs=3, min_fraction=min_fraction)
        ok_b, med_b = _same_sign_contrast(diffs_b, min_abs=3, min_fraction=min_fraction)
        if ok_a and ok_b and max(med_a, med_b) >= 4:
            return True

    span_a = _middle_span(side_a)
    span_b = _middle_span(side_b)
    if span_a <= 10 or span_b <= 10:
        diffs_ab = [a - b for a, b in zip(side_a, side_b, strict=True)]
        ok_ab, _ = _same_sign_contrast(diffs_ab, min_abs=4, min_fraction=step_min_fraction)
        if ok_ab:
            return True

    return False


def _group_contiguous(indices: Sequence[int], *, max_gap: int = 3) -> list[tuple[int, int]]:
    if not indices:
        return []
    ordered = sorted(indices)
    clusters: list[tuple[int, int]] = []
    start = ordered[0]
    end = ordered[0]
    for idx in ordered[1:]:
        if idx - end <= max_gap:
            end = idx
        else:
            clusters.append((start, end))
            start = idx
            end = idx
    clusters.append((start, end))
    return clusters


class PillowImageProcessor:
    """Pillow-backed region cropper, layout detector, and frame signature builder."""

    def _open_rgb(self, png_bytes: bytes) -> Any:
        from PIL import Image

        image = Image.open(io.BytesIO(png_bytes))
        return image.convert("RGB")

    def detect_chat_layout(self, png_bytes: bytes) -> DetectedChatLayout:
        """Detect WeChat sidebar, header, and composer splitters dynamically from pixels."""

        from PIL import Image

        gray = Image.open(io.BytesIO(png_bytes)).convert("L")
        w, h = gray.size
        if w < MINIMUM_USABLE_WIDTH or h < MINIMUM_USABLE_HEIGHT:
            return DetectedChatLayout(
                message_region=DEFAULT_MESSAGE_REGION,
                title_region=DEFAULT_TITLE_REGION,
                detection_mode="fallback",
                detected_left=False,
                detected_top=False,
                detected_bottom=False,
            )

        raw = gray.tobytes()

        # 1. Detect vertical split between left sidebar and right chat pane.
        y_top_scan = int(0.06 * h)
        y_bot_scan = max(y_top_scan + 8, int(0.94 * h))
        y_step = max(1, (y_bot_scan - y_top_scan) // 72)
        sample_ys = range(y_top_scan, y_bot_scan, y_step)
        v_offset = max(2, min(5, round(w * 0.004)))
        x_scan_start = max(v_offset, int(0.14 * w))
        x_scan_end = min(w - v_offset - 1, int(0.54 * w))
        v_candidates: list[int] = []
        for x in range(x_scan_start, x_scan_end + 1):
            vals = [raw[y * w + x] for y in sample_ys]
            side_a = [raw[y * w + (x - v_offset)] for y in sample_ys]
            side_b = [raw[y * w + (x + v_offset)] for y in sample_ys]
            if _is_uniform_divider_or_step(vals, side_a, side_b):
                v_candidates.append(x)

        v_clusters = _group_contiguous(v_candidates)
        if v_clusters:
            _, c_end = v_clusters[-1]
            chat_left_px = min(w - 32, c_end + 2)
            detected_left = True
        else:
            chat_left_px = max(2, round(w * 0.01))
            detected_left = False

        # 2. Horizontal scan inside the detected chat pane.
        pane_w = w - chat_left_px
        x_start = min(w - 4, chat_left_px + max(8, round(pane_w * 0.03)))
        x_end = max(x_start + 16, round(w * 0.96))
        x_step = max(1, (x_end - x_start) // 96)
        sample_xs = range(x_start, x_end, x_step)
        h_offset = max(2, min(5, round(h * 0.004)))

        def _row_matches(y: int) -> bool:
            row_off = y * w
            above_off = (y - h_offset) * w
            below_off = (y + h_offset) * w
            vals = [raw[row_off + x] for x in sample_xs]
            side_a = [raw[above_off + x] for x in sample_xs]
            side_b = [raw[below_off + x] for x in sample_xs]
            # Horizontal header/composer dividers span >=90% of the chat pane, unlike wide bubbles.
            return _is_uniform_divider_or_step(
                vals,
                side_a,
                side_b,
                min_fraction=0.90,
                step_min_fraction=0.90,
            )

        # Top header bar divider.
        top_scan_start = max(h_offset, int(0.03 * h))
        top_scan_end = min(h - h_offset - 1, int(0.20 * h))
        top_candidates = [y for y in range(top_scan_start, top_scan_end + 1) if _row_matches(y)]
        top_clusters = _group_contiguous(top_candidates)
        if top_clusters:
            _, c_end = top_clusters[-1]
            chat_top_px = c_end + 2
            detected_top = True
        else:
            chat_top_px = min(round(h * 0.14), max(round(h * 0.05), 64))
            detected_top = False

        # Bottom composer divider.
        bot_scan_start = max(chat_top_px + 32, int(0.45 * h))
        bot_scan_end = min(h - h_offset - 1, int(0.95 * h))
        bot_candidates = [y for y in range(bot_scan_start, bot_scan_end + 1) if _row_matches(y)]
        bot_clusters = _group_contiguous(bot_candidates)
        if bot_clusters:
            c_start, _ = bot_clusters[-1]
            chat_bottom_px = max(chat_top_px + 32, c_start - 1)
            detected_bottom = True
        else:
            chat_bottom_px = round(h * 0.92)
            detected_bottom = False

        left = round(max(0.0, min(0.85, chat_left_px / w)), 4)
        top = round(max(0.02, min(0.30, chat_top_px / h)), 4)
        bottom = round(max(top + 0.15, min(0.98, chat_bottom_px / h)), 4)
        message_region = NormalizedRegion(left=left, top=top, right=0.99, bottom=bottom)
        title_region = NormalizedRegion(
            left=left,
            top=round(min(0.01, top / 2), 4),
            right=max(round(left + 0.1, 4), 0.85),
            bottom=top,
        )
        detection_mode: Literal["auto_dividers", "auto_partial", "fallback"]
        if detected_top and detected_bottom:
            detection_mode = "auto_dividers"
        elif detected_left or detected_top or detected_bottom:
            detection_mode = "auto_partial"
        else:
            detection_mode = "fallback"

        return DetectedChatLayout(
            message_region=message_region,
            title_region=title_region,
            detection_mode=detection_mode,
            detected_left=detected_left,
            detected_top=detected_top,
            detected_bottom=detected_bottom,
        )

    def inspect_png(self, png_bytes: bytes) -> ImageFrameStats:
        image = self._open_rgb(png_bytes)
        width, height = image.size
        thumb = image.resize((SIGNATURE_GRID_SIZE, SIGNATURE_GRID_SIZE))
        pixels = list(thumb.getdata())
        total = max(1, len(pixels))
        non_black = sum(1 for r, g, b in pixels if (r + g + b) > 0)
        non_black_ratio = non_black / total
        unique_samples = len(set(pixels))
        usable = (
            width >= MINIMUM_USABLE_WIDTH
            and height >= MINIMUM_USABLE_HEIGHT
            and non_black_ratio >= MINIMUM_NON_BLACK_RATIO
            and unique_samples >= MINIMUM_UNIQUE_SAMPLES
        )
        return ImageFrameStats(
            width=width,
            height=height,
            non_black_ratio=round(non_black_ratio, 4),
            unique_samples=unique_samples,
            usable=usable,
        )

    def crop_and_resize(
        self,
        png_bytes: bytes,
        region: NormalizedRegion,
        *,
        max_width: int = DEFAULT_IMAGE_MAX_WIDTH,
    ) -> bytes:
        if max_width < 32:
            raise ValueError("max_width must be at least 32")
        from PIL import Image

        image = self._open_rgb(png_bytes)
        width, height = image.size
        cropped = image.crop(region.to_pixel_box(width, height))
        crop_w, crop_h = cropped.size
        if crop_w > max_width:
            scaled_h = max(1, round(crop_h * (max_width / crop_w)))
            cropped = cropped.resize((max_width, scaled_h), Image.Resampling.LANCZOS)
        output = io.BytesIO()
        cropped.save(output, format="PNG")
        return output.getvalue()

    def compute_frame_signature(self, png_bytes: bytes) -> bytes:
        from PIL import Image

        image = Image.open(io.BytesIO(png_bytes)).convert("L")
        thumb = image.resize((SIGNATURE_GRID_SIZE, SIGNATURE_GRID_SIZE))
        return bytes(thumb.getdata())


def frame_changed(
    previous: bytes | None,
    current: bytes,
    *,
    pixel_delta_threshold: int = 6,
    min_changed_fraction: float = 0.015,
    min_mean_delta: float = 2.0,
) -> bool:
    """Return True when two downsampled grayscale signatures differ meaningfully."""

    if previous is None or len(previous) != len(current) or not current:
        return True
    total = len(current)
    diff_sum = 0
    changed = 0
    for a, b in zip(previous, current, strict=True):
        delta = abs(a - b)
        diff_sum += delta
        if delta >= pixel_delta_threshold:
            changed += 1
    return (changed / total) >= min_changed_fraction or (diff_sum / total) >= min_mean_delta


def validate_loopback_http_url(url: str) -> str:
    parsed = urlsplit(url.strip())
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("Control Server HTTP URL must use http or https")
    if parsed.hostname not in LOOPBACK_HOSTS:
        raise ValueError("Control Server HTTP URL must target a loopback host")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Control Server HTTP URL must not contain credentials")
    return url.strip().rstrip("/")


class ControlServerVisualExtractor:
    """Calls Control Server's loopback vision endpoint without holding LLM keys in Python."""

    def __init__(self, base_url: str, *, timeout_seconds: float = 45.0) -> None:
        self._endpoint = f"{validate_loopback_http_url(base_url)}/api/v1/vision/chat-extract"
        if timeout_seconds <= 0:
            raise ValueError("Vision request timeout must be positive")
        self._timeout_seconds = timeout_seconds

    def extract_sync(
        self,
        *,
        message_png: bytes,
        title_png: bytes | None = None,
    ) -> VisualChatExtraction:
        return self._extract_sync(message_png, title_png)

    async def extract(
        self,
        *,
        message_png: bytes,
        title_png: bytes | None = None,
    ) -> VisualChatExtraction:
        return await asyncio.to_thread(self._extract_sync, message_png, title_png)

    def _extract_sync(self, message_png: bytes, title_png: bytes | None) -> VisualChatExtraction:
        payload: dict[str, object] = {
            "imageBase64": base64.b64encode(message_png).decode("ascii"),
            "mimeType": "image/png",
        }
        if title_png is not None:
            payload["titleImageBase64"] = base64.b64encode(title_png).decode("ascii")

        body = json.dumps(payload).encode("utf-8")
        request = urllib.request.Request(
            self._endpoint,
            data=body,
            headers={"content-type": "application/json"},
            method="POST",
        )
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(request, timeout=self._timeout_seconds) as response:
                raw_text = response.read().decode("utf-8")
        except urllib.error.HTTPError as error:
            code = _extract_error_code(error) or "VISION_UNAVAILABLE"
            raise DesktopActionFailure(code) from error
        except Exception as error:
            raise DesktopActionFailure("VISION_UNAVAILABLE") from error

        return parse_visual_extraction_json(raw_text)


def parse_visual_extraction_json(raw_text: str) -> VisualChatExtraction:
    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as error:
        raise DesktopActionFailure("VISION_EXTRACTION_INVALID") from error
    if not isinstance(data, dict):
        raise DesktopActionFailure("VISION_EXTRACTION_INVALID")

    title_value = data.get("conversationTitle")
    if title_value is not None and not isinstance(title_value, str):
        raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
    title = title_value.strip() if isinstance(title_value, str) else None
    if title == "":
        title = None

    raw_messages = data.get("messages")
    if not isinstance(raw_messages, list):
        raise DesktopActionFailure("VISION_EXTRACTION_INVALID")

    parsed_messages: list[ExtractedVisualMessage] = []
    for item in raw_messages[:MAXIMUM_VISIBLE_MESSAGES]:
        if not isinstance(item, dict):
            raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
        role = item.get("senderRole")
        text = item.get("text")
        position_index = item.get("positionIndex")
        if role not in {"peer", "self"}:
            raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
        if not isinstance(text, str) or not text.strip():
            raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
        if isinstance(position_index, bool) or not isinstance(position_index, int):
            raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
        if position_index < 0:
            raise DesktopActionFailure("VISION_EXTRACTION_INVALID")
        parsed_messages.append(
            ExtractedVisualMessage(
                sender_role=role,
                text=text.strip()[:MAXIMUM_MESSAGE_LENGTH],
                position_index=position_index,
            )
        )

    model_value = data.get("model")
    model = model_value if isinstance(model_value, str) and model_value else "vision"
    return VisualChatExtraction(
        conversation_title=title,
        messages=tuple(parsed_messages),
        model=model,
    )


def _extract_error_code(error: urllib.error.HTTPError) -> str | None:
    try:
        body = error.read().decode("utf-8")
        data = json.loads(body)
        if isinstance(data, dict) and isinstance(data.get("code"), str):
            return str(data["code"])
    except Exception:
        return None
    return None


def _normalize_peer_key(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).strip()
    return re.sub(r"\s+", " ", normalized)


def extract_new_peer_messages(
    previous_normalized: Sequence[str],
    current: Sequence[ExtractedVisualMessage],
) -> list[ExtractedVisualMessage]:
    """Return only newly arrived trailing peer messages across scroll-shifted screenshots."""

    if not current:
        return []
    if not previous_normalized:
        return list(current)

    prev = list(previous_normalized)
    curr_keys = [_normalize_peer_key(item.text) for item in current]
    max_overlap = min(len(prev), len(curr_keys))
    for overlap in range(max_overlap, 0, -1):
        if prev[-overlap:] == curr_keys[:overlap]:
            return list(current[overlap:])

    for anchor_offset in (-1, -2):
        if abs(anchor_offset) > len(prev):
            continue
        anchor = prev[anchor_offset]
        for idx in range(len(curr_keys) - 1, -1, -1):
            if curr_keys[idx] == anchor:
                return list(current[idx + 1 :])

    return list(current)


class SyncVisualChatExtractor(Protocol):
    def extract_sync(
        self,
        *,
        message_png: bytes,
        title_png: bytes | None = None,
    ) -> VisualChatExtraction: ...


def compute_composer_click_point(
    bounds: ElementBounds,
    layout: DetectedChatLayout,
) -> ScreenPoint:
    """Compute a physical screen coordinate inside the detected WeChat composer input area."""

    if not layout.detected_bottom:
        raise DesktopActionFailure("CHAT_INPUT_NOT_FOUND")
    rel_x = (layout.message_region.left + layout.message_region.right) / 2.0
    rel_y = layout.message_region.bottom + 0.45 * (1.0 - layout.message_region.bottom)
    point = ScreenPoint(
        x=bounds.left + round(bounds.width * rel_x),
        y=bounds.top + round(bounds.height * rel_y),
    )
    if not bounds.contains(point):
        raise DesktopActionFailure("UI_ELEMENT_OUT_OF_VIEW")
    return point


class VisualWeChatReplyHelper:
    """Visual title verification and composer click-point locator for WeChat 4.x replies."""

    def __init__(
        self,
        extractor: SyncVisualChatExtractor,
        *,
        processor: ImageRegionProcessor | None = None,
    ) -> None:
        self._extractor = extractor
        self._processor: ImageRegionProcessor = processor or PillowImageProcessor()

    def detect_layout(self, window_png: bytes) -> DetectedChatLayout:
        stats = self._processor.inspect_png(window_png)
        if not stats.usable:
            raise DesktopActionFailure("CAPTURE_IMAGE_BLANK")
        return self._processor.detect_chat_layout(window_png)

    def inspect_and_read_title(self, window_png: bytes) -> tuple[str, DetectedChatLayout]:
        layout = self.detect_layout(window_png)
        message_png = self._processor.crop_and_resize(window_png, layout.message_region)
        title_png = self._processor.crop_and_resize(window_png, layout.title_region)
        extraction = self._extractor.extract_sync(message_png=message_png, title_png=title_png)
        title = extraction.conversation_title.strip() if extraction.conversation_title else ""
        if not title:
            raise DesktopActionFailure("CONVERSATION_TITLE_NOT_FOUND")
        return (title, layout)

    def composer_click_point(
        self,
        bounds: ElementBounds,
        layout: DetectedChatLayout,
    ) -> ScreenPoint:
        return compute_composer_click_point(bounds, layout)


class WeChatVisualMessageSource:
    """WeChatMessageSource driven by window screenshots + Control Server vision parsing."""

    def __init__(
        self,
        backend: ChatWindowCaptureBackend,
        extractor: VisualChatExtractor,
        *,
        process_name: str = DEFAULT_WECHAT_PROCESS,
        title_contains: str | None = None,
        expected_conversation: str | None = None,
        message_region: NormalizedRegion | None = None,
        title_region: NormalizedRegion | None = DEFAULT_TITLE_REGION,
        image_processor: ImageRegionProcessor | None = None,
        ignored_content_prefixes: Sequence[str] = (),
        max_width: int = DEFAULT_IMAGE_MAX_WIDTH,
        clock: Callable[[], datetime] | None = None,
        incremental_only: bool = False,
        skip_initial_messages: bool = False,
        session_id: str | None = None,
        log: Callable[[str], None] | None = None,
    ) -> None:
        self._backend = backend
        self._extractor = extractor
        self._process_name = process_name
        self._title_contains = title_contains
        self._expected_conversation = (
            expected_conversation.strip()
            if expected_conversation and expected_conversation.strip()
            else None
        )
        self._message_region = message_region
        self._title_region = title_region
        self._processor: ImageRegionProcessor = image_processor or PillowImageProcessor()
        self._ignored_prefixes = tuple(prefix for prefix in ignored_content_prefixes if prefix)
        self._max_width = max_width
        self._clock = clock or (lambda: datetime.now(UTC))
        self._incremental_only = incremental_only
        self._skip_initial_messages = skip_initial_messages
        if session_id is not None and not session_id.strip():
            raise ValueError("Visual source session_id must not be empty")
        self._session_id = session_id.strip() if session_id is not None else uuid4().hex[:12]
        self._log: Callable[[str], None] = log or (lambda _message: None)
        self._last_signature: bytes | None = None
        self._last_region: NormalizedRegion | None = None
        self._previous_peer_keys: list[str] = []
        self._initialized_baseline = False
        self._emitted_sequence = 0
        self.last_extraction: VisualChatExtraction | None = None
        self.last_layout: DetectedChatLayout | None = None
        self.last_message_region: NormalizedRegion | None = None

    async def poll(self) -> Sequence[VisibleChatMessage]:
        target = await asyncio.to_thread(
            self._backend.find_window,
            self._process_name,
            self._title_contains,
        )
        window_png = await asyncio.to_thread(self._backend.capture_window_png, target)
        stats = await asyncio.to_thread(self._processor.inspect_png, window_png)
        if not stats.usable:
            raise DesktopActionFailure("CAPTURE_IMAGE_BLANK")

        if self._message_region is None:
            layout = await asyncio.to_thread(self._processor.detect_chat_layout, window_png)
            active_message_region = layout.message_region
            self.last_layout = layout
            if self._title_region is None:
                active_title_region = None
            elif self._title_region == DEFAULT_TITLE_REGION:
                active_title_region = layout.title_region
            else:
                active_title_region = self._title_region
        else:
            active_message_region = self._message_region
            active_title_region = self._title_region
            self.last_layout = None

        self.last_message_region = active_message_region
        if self._last_region is not None and _region_shifted(
            self._last_region, active_message_region
        ):
            self._last_signature = None

        message_png = await asyncio.to_thread(
            self._processor.crop_and_resize,
            window_png,
            active_message_region,
            max_width=self._max_width,
        )
        signature = await asyncio.to_thread(self._processor.compute_frame_signature, message_png)
        if not frame_changed(self._last_signature, signature):
            return ()

        title_png: bytes | None = None
        if active_title_region is not None and self._expected_conversation is None:
            title_png = await asyncio.to_thread(
                self._processor.crop_and_resize,
                window_png,
                active_title_region,
                max_width=self._max_width,
            )

        extraction = await self._extractor.extract(
            message_png=message_png,
            title_png=title_png,
        )
        # Only advance the frame gate after extraction succeeds so transient failures retry.
        self._last_signature = signature
        self._last_region = active_message_region
        self.last_extraction = extraction

        conversation_label = (
            self._expected_conversation
            or extraction.conversation_title
            or target.title.strip()
            or "wechat-conversation"
        )[:MAXIMUM_LABEL_LENGTH]
        observed_at = self._clock()

        filtered_peers: list[ExtractedVisualMessage] = []
        for item in extraction.messages:
            if item.sender_role != "peer":
                continue
            text = item.text.strip()
            if not text or _NOISE_TEXT_PATTERN.fullmatch(text) is not None:
                continue
            if any(text.startswith(prefix) for prefix in self._ignored_prefixes):
                continue
            filtered_peers.append(
                ExtractedVisualMessage(
                    sender_role=item.sender_role,
                    text=text[:MAXIMUM_MESSAGE_LENGTH],
                    position_index=item.position_index,
                )
            )
            if len(filtered_peers) >= MAXIMUM_VISIBLE_MESSAGES:
                break

        if self._incremental_only:
            curr_keys = [_normalize_peer_key(item.text) for item in filtered_peers]
            if not self._initialized_baseline:
                self._initialized_baseline = True
                self._previous_peer_keys = curr_keys
                layout_mode = self.last_layout.detection_mode if self.last_layout else "override"
                self._log(
                    f"WeChat visual baseline ready (skipped {len(curr_keys)} existing message(s), "
                    f"layout={layout_mode}, bottom={active_message_region.bottom:.3f}); "
                    "waiting for new messages."
                )
                if self._skip_initial_messages:
                    return ()
                selected_peers = filtered_peers
            else:
                selected_peers = extract_new_peer_messages(self._previous_peer_keys, filtered_peers)
                if curr_keys:
                    self._previous_peer_keys = curr_keys
        else:
            selected_peers = filtered_peers

        messages: list[VisibleChatMessage] = []
        for item in selected_peers:
            source_id: str | None = None
            if self._incremental_only:
                self._emitted_sequence += 1
                source_id = f"visual-{self._session_id}-seq-{self._emitted_sequence}"
            messages.append(
                VisibleChatMessage(
                    conversation_label=conversation_label,
                    sender_label=conversation_label,
                    content=item.text,
                    observed_at=observed_at,
                    visible_index=item.position_index,
                    source_message_id=source_id,
                )
            )
        if messages and self._incremental_only:
            self._log(f"WeChat visual detected {len(messages)} new peer message(s).")
        return tuple(messages)
