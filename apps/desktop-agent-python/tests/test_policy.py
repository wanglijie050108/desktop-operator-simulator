from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from desktop_agent.policy import ALL_DESKTOP_ACTIONS, AgentCommandPolicy
from desktop_agent.protocol import (
    DesktopInspectTreeArguments,
    DesktopInspectTreePayload,
)


def test_parse_empty_allowlist_enables_known_actions() -> None:
    assert AgentCommandPolicy.parse_allowed_actions(None) == ALL_DESKTOP_ACTIONS
    assert AgentCommandPolicy.parse_allowed_actions("  ") == ALL_DESKTOP_ACTIONS


def test_parse_allowlist_preserves_explicit_selection() -> None:
    assert AgentCommandPolicy.parse_allowed_actions(
        "WINDOW_ACTIVATE, TAKE_SCREENSHOT"
    ) == frozenset({"WINDOW_ACTIVATE", "TAKE_SCREENSHOT"})


@pytest.mark.parametrize(
    ("value", "message"),
    [
        ("UNKNOWN_ACTION", "Unknown desktop action"),
        (",,", "At least one allowed action"),
    ],
)
def test_parse_allowlist_rejects_invalid_values(value: str, message: str) -> None:
    with pytest.raises(ValueError, match=message):
        AgentCommandPolicy.parse_allowed_actions(value)


def test_policy_rejects_invalid_configuration() -> None:
    with pytest.raises(ValueError, match="At least one"):
        AgentCommandPolicy(frozenset())
    with pytest.raises(ValueError, match="lifetime"):
        AgentCommandPolicy(maximum_command_lifetime=timedelta(0))


def test_all_mouse_actions_are_known_and_selectable() -> None:
    mouse_actions = frozenset(
        {
            "MOUSE_MOVE",
            "MOUSE_CLICK",
            "MOUSE_DRAG",
            "MOUSE_SCROLL",
            "MOUSE_CLICK_POSITION",
        }
    )

    assert mouse_actions <= ALL_DESKTOP_ACTIONS
    assert AgentCommandPolicy.parse_allowed_actions("MOUSE_CLICK,MOUSE_SCROLL") == frozenset(
        {"MOUSE_CLICK", "MOUSE_SCROLL"}
    )
    assert AgentCommandPolicy(mouse_actions) is not None


def test_observation_action_is_allowlisted_and_accepted() -> None:
    assert "DESKTOP_INSPECT_TREE" in ALL_DESKTOP_ACTIONS
    assert AgentCommandPolicy.parse_allowed_actions("DESKTOP_INSPECT_TREE") == frozenset(
        {"DESKTOP_INSPECT_TREE"}
    )

    now = datetime.now(UTC)
    command = DesktopInspectTreePayload(
        command_id=uuid4(),
        task_id=uuid4(),
        expires_at=now + timedelta(minutes=1),
        action="DESKTOP_INSPECT_TREE",
        arguments=DesktopInspectTreeArguments(process_name="notepad.exe"),
    )

    assert AgentCommandPolicy().evaluate(command, now) is None
