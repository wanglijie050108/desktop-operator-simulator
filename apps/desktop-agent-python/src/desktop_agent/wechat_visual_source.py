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
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, Protocol
from urllib.parse import urlsplit

from .wechat_ingress import (
    MAXIMUM_LABEL_LENGTH,
    MAXIMUM_MESSAGE_LENGTH,
    VisibleChatMessage,
)
from .windows_executor import DesktopActionFailure, WindowTarget

DEFAULT_WECHAT_PROCESS = "Weixin.exe"
MAXIMUM_VISIBLE_MESSAGES = 50

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
DEFAULT_IMAGE_MAX_WIDTH = 1_024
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


# Standard WeChat layout: sidebar ~27% width, title bar top ~8%, composer bottom ~23%.
DEFAULT_MESSAGE_REGION = NormalizedRegion(0.27, 0.08, 0.99, 0.77)
DEFAULT_TITLE_REGION = NormalizedRegion(0.27, 0.01, 0.85, 0.08)


def parse_normalized_region(raw: str) -> NormalizedRegion:
    parts = [part.strip() for part in raw.split(",")]
    if len(parts) != 4:
        raise ValueError("Region must have four comma-separated numbers: left,top,right,bottom")
    try:
        left, top, right, bottom = (float(part) for part in parts)
    except ValueError as error:
        raise ValueError("Region coordinates must be numbers") from error
    return NormalizedRegion(left=left, top=top, right=right, bottom=bottom)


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


class PillowImageProcessor:
    """Pillow-backed region cropper, blank-frame detector, and frame signature builder."""

    def _open_rgb(self, png_bytes: bytes) -> Any:
        from PIL import Image

        image = Image.open(io.BytesIO(png_bytes))
        return image.convert("RGB")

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
    min_changed_fraction: float = 0.005,
    min_mean_delta: float = 1.5,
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

    def __init__(self, base_url: str, *, timeout_seconds: float = 30.0) -> None:
        self._endpoint = f"{validate_loopback_http_url(base_url)}/api/v1/vision/chat-extract"
        if timeout_seconds <= 0:
            raise ValueError("Vision request timeout must be positive")
        self._timeout_seconds = timeout_seconds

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
        message_region: NormalizedRegion = DEFAULT_MESSAGE_REGION,
        title_region: NormalizedRegion | None = DEFAULT_TITLE_REGION,
        image_processor: ImageRegionProcessor | None = None,
        ignored_content_prefixes: Sequence[str] = (),
        max_width: int = DEFAULT_IMAGE_MAX_WIDTH,
        clock: Callable[[], datetime] | None = None,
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
        self._last_signature: bytes | None = None
        self.last_extraction: VisualChatExtraction | None = None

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

        message_png = await asyncio.to_thread(
            self._processor.crop_and_resize,
            window_png,
            self._message_region,
            max_width=self._max_width,
        )
        signature = await asyncio.to_thread(self._processor.compute_frame_signature, message_png)
        if not frame_changed(self._last_signature, signature):
            return ()

        title_png: bytes | None = None
        if self._title_region is not None and self._expected_conversation is None:
            title_png = await asyncio.to_thread(
                self._processor.crop_and_resize,
                window_png,
                self._title_region,
                max_width=self._max_width,
            )

        extraction = await self._extractor.extract(
            message_png=message_png,
            title_png=title_png,
        )
        # Only advance the frame gate after extraction succeeds so transient failures retry.
        self._last_signature = signature
        self.last_extraction = extraction

        conversation_label = (
            self._expected_conversation
            or extraction.conversation_title
            or target.title.strip()
            or "wechat-conversation"
        )[:MAXIMUM_LABEL_LENGTH]
        observed_at = self._clock()

        messages: list[VisibleChatMessage] = []
        for item in extraction.messages:
            if item.sender_role != "peer":
                continue
            text = item.text.strip()
            if not text or _NOISE_TEXT_PATTERN.fullmatch(text) is not None:
                continue
            if any(text.startswith(prefix) for prefix in self._ignored_prefixes):
                continue
            messages.append(
                VisibleChatMessage(
                    conversation_label=conversation_label,
                    sender_label=conversation_label,
                    content=text[:MAXIMUM_MESSAGE_LENGTH],
                    observed_at=observed_at,
                    visible_index=item.position_index,
                )
            )
            if len(messages) >= MAXIMUM_VISIBLE_MESSAGES:
                break
        return tuple(messages)
