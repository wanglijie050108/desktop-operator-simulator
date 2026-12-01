"""UIA-based WeChat message source behind a cross-platform testable boundary.

The locator constants below come from the 2026-11-17 read-only inspection of a WeChat 4.x
build that exposed ``current_chat_name_label`` / ``chat_message_list``. The exact message
item structure is still **not calibrated on the current target**: the machines available on
2026-11-29 (Weixin 4.2.1.9 and 4.1.12.26) return no UIA provider at all, so live ingestion
must stay disabled until a target with an accessible tree can run the receive spike.

The extractor is deliberately fail-closed: it only reads inside ``chat_message_list`` and
only treats ``ListItem`` controls as messages. If that list is absent, it returns no
messages instead of falling back to "every visible Text node", which previously turned
titles, buttons and timestamps into fake chat messages.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from .uia_inspection import RawUiaControlNode
from .wechat_ingress import VisibleChatMessage, WeChatMessageSource
from .windows_executor import WindowTarget, normalize_process_name

DEFAULT_WECHAT_PROCESS = "Weixin.exe"
MAXIMUM_CONTROL_NODES = 4_000
MAXIMUM_VISIBLE_MESSAGES = 50
MAXIMUM_MESSAGE_LENGTH = 4_000

# Calibrated from the 2026-11-17 inspection. Keep these as the only title/list selectors:
# a broad fallback is what made the previous heuristic misread UI chrome as messages.
CHAT_TITLE_AUTOMATION_IDS: frozenset[str] = frozenset({"current_chat_name_label"})
MESSAGE_LIST_AUTOMATION_ID = "chat_message_list"
MESSAGE_ITEM_CONTROL_TYPES: frozenset[str] = frozenset({"ListItem"})
# Optional class-name selectors for builds that expose class names but not ListItem types.
# Empty until a real message-item inspection confirms a stable value.
MESSAGE_ITEM_CLASS_NAMES: frozenset[str] = frozenset()

# Time separators and date labels are rendered inside the message list but are not messages.
_NOISE_TEXT_PATTERN = re.compile(
    r"^(?:\d{1,2}:\d{2}(?::\d{2})?|昨天|今天|星期[一二三四五六日天]|"
    r"\d{4}年\d{1,2}月\d{1,2}日)$"
)


class WeChatUiABackend(Protocol):
    """Minimal backend surface needed to ingest the active WeChat conversation."""

    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget: ...

    def collect_control_tree(
        self, target: WindowTarget, maximum_nodes: int
    ) -> tuple[list[RawUiaControlNode], bool]: ...


@dataclass(frozen=True, slots=True)
class ConversationSnapshot:
    conversation_label: str
    messages: tuple[VisibleChatMessage, ...]


def extract_conversation(
    nodes: Sequence[RawUiaControlNode],
    *,
    window_title: str,
    clock: datetime | None = None,
    ignored_content_prefixes: Sequence[str] = (),
) -> ConversationSnapshot:
    """Extract the active conversation from a UIA control tree.

    ``ignored_content_prefixes`` lets a caller drop messages the agent itself sent (for
    example the receive spike's ``【HOS-ACK】`` replies) when the tree does not expose a
    reliable own/peer marker. It is a bounded fallback, not a substitute for structural
    own-message detection.
    """

    if clock is None:
        clock = datetime.now(UTC)
    conversation_label = _resolve_conversation_label(nodes, window_title)
    ignored = tuple(prefix for prefix in ignored_content_prefixes if prefix)
    messages: list[VisibleChatMessage] = []
    index = 0
    for item, descendants in _message_items(nodes):
        content = _message_content(item, descendants, conversation_label)
        if content == "":
            continue
        if any(content.startswith(prefix) for prefix in ignored):
            continue
        messages.append(
            VisibleChatMessage(
                conversation_label=conversation_label,
                sender_label=conversation_label,
                content=content,
                observed_at=clock,
                visible_index=index,
            )
        )
        index += 1
        if index >= MAXIMUM_VISIBLE_MESSAGES:
            break
    return ConversationSnapshot(conversation_label, tuple(messages))


def _resolve_conversation_label(nodes: Sequence[RawUiaControlNode], window_title: str) -> str:
    for node in nodes:
        if node.visible and node.automation_id in CHAT_TITLE_AUTOMATION_IDS and node.name.strip():
            return node.name.strip()
    return window_title.strip() or "wechat-conversation"


def _message_items(
    nodes: Sequence[RawUiaControlNode],
) -> tuple[tuple[RawUiaControlNode, tuple[RawUiaControlNode, ...]], ...]:
    """Return outermost message items inside the message-list subtree.

    A message item is a visible ``ListItem`` (or a calibrated class name) at the shallowest
    depth found under ``chat_message_list``. Restricting to that depth keeps a nested list
    item from being emitted twice.
    """

    root_index = next(
        (
            index
            for index, node in enumerate(nodes)
            if node.visible and node.automation_id == MESSAGE_LIST_AUTOMATION_ID
        ),
        None,
    )
    if root_index is None:
        return ()

    root = nodes[root_index]
    subtree_end = len(nodes)
    for index in range(root_index + 1, len(nodes)):
        if nodes[index].depth <= root.depth:
            subtree_end = index
            break

    candidates = [
        (index, nodes[index])
        for index in range(root_index + 1, subtree_end)
        if nodes[index].visible
        and (
            nodes[index].control_type in MESSAGE_ITEM_CONTROL_TYPES
            or nodes[index].class_name in MESSAGE_ITEM_CLASS_NAMES
        )
    ]
    if not candidates:
        return ()

    shallowest = min(node.depth for _, node in candidates)
    items: list[tuple[RawUiaControlNode, tuple[RawUiaControlNode, ...]]] = []
    for index, node in candidates:
        if node.depth != shallowest:
            continue
        descendants: list[RawUiaControlNode] = []
        for child_index in range(index + 1, subtree_end):
            if nodes[child_index].depth <= node.depth:
                break
            descendants.append(nodes[child_index])
        items.append((node, tuple(descendants)))
    return tuple(items)


def _message_content(
    item: RawUiaControlNode,
    descendants: Sequence[RawUiaControlNode],
    conversation_label: str,
) -> str:
    """Choose one text label for a message item.

    The preferred source is the item's own name. If that is empty, the longest visible
    descendant label is used. This is a bounded heuristic: a calibrated build should
    replace it with the exact message text control once the receive spike can inspect one.
    """

    labels: list[str] = []
    for node in (item, *descendants):
        if not node.visible:
            continue
        text = node.name.strip()
        if text == "" or text == conversation_label:
            continue
        if _NOISE_TEXT_PATTERN.fullmatch(text) is not None:
            continue
        labels.append(text)
    if not labels:
        return ""
    # A single message item often exposes its text as the longest label; shorter siblings
    # are sender names, timestamps or status text.
    return max(labels, key=len)[:MAXIMUM_MESSAGE_LENGTH]


class WeChatUiAMessageSource(WeChatMessageSource):
    """Reads the active WeChat conversation from UIA via a :class:`WeChatUiABackend`."""

    def __init__(
        self,
        backend: WeChatUiABackend,
        *,
        process_name: str = DEFAULT_WECHAT_PROCESS,
        maximum_nodes: int = MAXIMUM_CONTROL_NODES,
        ignored_content_prefixes: Sequence[str] = (),
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self._backend = backend
        self._process_name = normalize_process_name(process_name)
        self._maximum_nodes = maximum_nodes
        self._ignored_content_prefixes = tuple(ignored_content_prefixes)
        self._clock: Callable[[], datetime] = clock or (lambda: datetime.now(UTC))

    async def poll(self) -> Sequence[VisibleChatMessage]:
        return await asyncio.to_thread(self._poll_sync)

    def _poll_sync(self) -> list[VisibleChatMessage]:
        target = self._backend.find_window(self._process_name, None)
        raw_nodes, _ = self._backend.collect_control_tree(target, self._maximum_nodes)
        snapshot = extract_conversation(
            raw_nodes,
            window_title=target.title,
            clock=self._clock(),
            ignored_content_prefixes=self._ignored_content_prefixes,
        )
        return list(snapshot.messages)
