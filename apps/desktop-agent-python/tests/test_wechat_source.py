"""Tests for the UIA-based WeChat message source using mock control trees."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest

from desktop_agent.uia_inspection import RawUiaControlNode
from desktop_agent.wechat_source import (
    ConversationSnapshot,
    WeChatUiAMessageSource,
    extract_conversation,
)
from desktop_agent.windows_executor import WindowTarget


def node(
    *,
    depth: int = 0,
    control_type: str = "Text",
    name: str = "",
    visible: bool = True,
    automation_id: str = "",
    class_name: str = "Mock",
) -> RawUiaControlNode:
    return RawUiaControlNode(
        depth=depth,
        control_type=control_type,
        class_name=class_name,
        automation_id=automation_id,
        name=name,
        enabled=True,
        visible=visible,
    )


def list_item(content: str, *, depth: int = 3, name: str | None = None) -> list[RawUiaControlNode]:
    """A ListItem whose text is either its own Name or a child Text node."""
    item_name = content if name is None else name
    nodes = [node(depth=depth, control_type="ListItem", name=item_name)]
    if name is not None and content:
        nodes.append(node(depth=depth + 1, control_type="Text", name=content))
    return nodes


def conversation_tree(
    messages: list[str] | None = None,
    *,
    title: str = "韩孟航",
    title_visible: bool = True,
    include_list: bool = True,
    extra_nodes: list[RawUiaControlNode] | None = None,
) -> list[RawUiaControlNode]:
    nodes = [
        node(depth=0, control_type="Window", name="微信"),
        node(depth=1, control_type="Pane", name="微信"),
        node(
            depth=2,
            control_type="Text",
            name=title,
            automation_id="current_chat_name_label",
            visible=title_visible,
        ),
    ]
    if include_list:
        nodes.append(
            node(
                depth=2,
                control_type="List",
                name="消息",
                automation_id="chat_message_list",
            )
        )
        for message in messages or []:
            nodes.extend(list_item(message))
    nodes.append(
        node(
            depth=2,
            control_type="Edit",
            name="输入",
            automation_id="chat_input_field",
        )
    )
    if extra_nodes:
        nodes.extend(extra_nodes)
    return nodes


class FakeWeChatBackend:
    def __init__(self, nodes: list[RawUiaControlNode], title: str = "WeChat") -> None:
        self._nodes = nodes
        self._title = title
        self.poll_calls = 0

    def find_window(self, process_name: str, title_contains: str | None) -> WindowTarget:
        return WindowTarget(
            handle=1,
            process_id=2,
            process_name=process_name.casefold(),
            title=self._title,
        )

    def collect_control_tree(
        self, target: WindowTarget, maximum_nodes: int
    ) -> tuple[list[RawUiaControlNode], bool]:
        self.poll_calls += 1
        return self._nodes[:maximum_nodes], False


def test_uses_current_chat_name_label_as_conversation_label() -> None:
    nodes = conversation_tree(["你好"], title="韩孟航")

    snapshot = extract_conversation(nodes, window_title="微信")

    assert snapshot.conversation_label == "韩孟航"
    assert [message.content for message in snapshot.messages] == ["你好"]


def test_ignores_text_outside_the_message_list() -> None:
    nodes = conversation_tree(
        ["真实消息"],
        extra_nodes=[
            node(depth=2, control_type="Text", name="外部标题噪声"),
            node(depth=2, control_type="ListItem", name="外部列表噪声"),
        ],
    )

    snapshot = extract_conversation(nodes, window_title="微信")

    assert [message.content for message in snapshot.messages] == ["真实消息"]


def test_returns_no_messages_when_message_list_is_absent() -> None:
    nodes = conversation_tree(["不应读取"], include_list=False)

    snapshot = extract_conversation(nodes, window_title="微信")

    assert snapshot.messages == ()
    assert snapshot.conversation_label == "韩孟航"


def test_prefers_list_item_name_and_falls_back_to_child_text() -> None:
    nodes = conversation_tree([])
    list_index = next(
        index for index, item in enumerate(nodes) if item.automation_id == "chat_message_list"
    )
    nodes[list_index + 1 : list_index + 1] = [
        *list_item("自身 Name 文本"),
        *list_item("子 Text 文本", name=""),
    ]

    snapshot = extract_conversation(nodes, window_title="微信")

    assert [message.content for message in snapshot.messages] == [
        "自身 Name 文本",
        "子 Text 文本",
    ]


def test_only_outermost_list_items_are_messages() -> None:
    nodes = conversation_tree([])
    list_index = next(
        index for index, item in enumerate(nodes) if item.automation_id == "chat_message_list"
    )
    nodes[list_index + 1 : list_index + 1] = [
        node(depth=3, control_type="ListItem", name="外层消息"),
        node(depth=4, control_type="ListItem", name="内层噪声"),
    ]

    snapshot = extract_conversation(nodes, window_title="微信")

    assert [message.content for message in snapshot.messages] == ["外层消息"]


def test_filters_timestamps_and_empty_items() -> None:
    nodes = conversation_tree(["12:30", "昨天", "有效消息", ""])

    snapshot = extract_conversation(nodes, window_title="微信")

    assert [message.content for message in snapshot.messages] == ["有效消息"]


def test_ignores_configured_own_message_prefixes() -> None:
    nodes = conversation_tree(["对方消息", "【HOS-ACK】01-deadbeef"])

    snapshot = extract_conversation(
        nodes,
        window_title="微信",
        ignored_content_prefixes=("【HOS-ACK】",),
    )

    assert [message.content for message in snapshot.messages] == ["对方消息"]


def test_extraction_caps_visible_message_count() -> None:
    nodes = conversation_tree([f"m{i}" for i in range(80)])

    snapshot = extract_conversation(nodes, window_title="微信")

    assert len(snapshot.messages) == 50


def test_extraction_uses_clock_for_observation_time() -> None:
    clock = datetime(2026, 10, 1, 12, 0, 0, tzinfo=UTC)
    nodes = conversation_tree(["hi"])

    snapshot = extract_conversation(nodes, window_title="微信", clock=clock)

    assert snapshot.messages[0].observed_at == clock


def test_blank_title_falls_back_to_synthetic_label() -> None:
    nodes = conversation_tree(["hi"], title="   ", title_visible=False)

    snapshot = extract_conversation(nodes, window_title="   ")

    assert snapshot.conversation_label == "wechat-conversation"


@pytest.mark.asyncio
async def test_source_poll_returns_calibrated_messages_from_backend() -> None:
    backend = FakeWeChatBackend(conversation_tree(["Alice", "Send me the summary."]))
    source = WeChatUiAMessageSource(backend, process_name="WeChat.exe")

    messages = await source.poll()

    assert [message.content for message in messages] == [
        "Alice",
        "Send me the summary.",
    ]
    assert all(message.conversation_label == "韩孟航" for message in messages)
    assert backend.poll_calls == 1


@pytest.mark.asyncio
async def test_source_applies_ignored_prefixes_and_clock() -> None:
    clock = datetime(2026, 10, 1, 12, 0, 0, tzinfo=UTC)
    backend = FakeWeChatBackend(conversation_tree(["对方", "【HOS-ACK】x"]))
    source = WeChatUiAMessageSource(
        backend,
        process_name="WeChat.exe",
        ignored_content_prefixes=("【HOS-ACK】",),
        clock=lambda: clock,
    )

    messages = await source.poll()

    assert [message.content for message in messages] == ["对方"]
    assert messages[0].observed_at == clock


def test_extraction_empty_tree_yields_no_messages() -> None:
    snapshot = extract_conversation([], window_title="WeChat")
    assert snapshot.messages == ()
    assert snapshot.conversation_label == "WeChat"


def test_snapshot_type_is_exposed() -> None:
    snapshot = extract_conversation(conversation_tree(["hi"]), window_title="微信")
    assert isinstance(snapshot, ConversationSnapshot)
