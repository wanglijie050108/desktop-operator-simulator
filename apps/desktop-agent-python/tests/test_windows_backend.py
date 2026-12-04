from __future__ import annotations

import ctypes
import subprocess
from pathlib import Path
from threading import Lock
from types import SimpleNamespace

import pytest

from desktop_agent import windows_backend as windows_backend_module
from desktop_agent.protocol import ControlLocator, MouseButton
from desktop_agent.windows_backend import PywinautoWindowsBackend
from desktop_agent.windows_executor import (
    DesktopActionFailure,
    DisplayProfile,
    ElementBounds,
    ScreenPoint,
    WindowTarget,
)


class FakeControl:
    """Synthetic UIA control used to exercise semantic locator matching."""

    def __init__(
        self,
        *,
        control_type: str = "Button",
        auto_id: str = "",
        name: str = "",
        class_name: str = "FixtureControl",
        bounds: tuple[int, int, int, int] = (0, 0, 10, 10),
        visible: bool = True,
        enabled: bool = True,
        focus_on_set: bool = True,
        focus_on_click: bool = True,
        value: str = "",
    ) -> None:
        self.element_info = SimpleNamespace(
            control_type=control_type,
            class_name=class_name,
            automation_id=auto_id,
            name=name,
        )
        self._bounds = bounds
        self._visible = visible
        self._enabled = enabled
        self._focus = False
        self._focus_on_set = focus_on_set
        self._focus_on_click = focus_on_click
        self._value = value
        self.set_focus_calls = 0
        self.click_calls = 0

    def matches(self, criteria: dict[str, str]) -> bool:
        expected_control_type = criteria.get("control_type")
        if expected_control_type is not None and (
            self.element_info.control_type.casefold() != expected_control_type.casefold()
        ):
            return False
        expected_auto_id = criteria.get("auto_id")
        if expected_auto_id is not None and (
            self.element_info.automation_id.casefold() != expected_auto_id.casefold()
        ):
            return False
        expected_title = criteria.get("title")
        return expected_title is None or self.element_info.name == expected_title

    def is_visible(self) -> bool:
        return self._visible

    def is_enabled(self) -> bool:
        return self._enabled

    def set_focus(self) -> None:
        self.set_focus_calls += 1
        if self._focus_on_set:
            self._focus = True

    def has_keyboard_focus(self) -> bool:
        return self._focus

    def click_input(self) -> None:
        self.click_calls += 1
        if self._focus_on_click:
            self._focus = True

    def get_value(self) -> str:
        return self._value

    def texts(self) -> list[str]:
        return [self._value]

    def receive_text(self, text: str) -> None:
        self._value += text

    def rectangle(self) -> SimpleNamespace:
        left, top, right, bottom = self._bounds
        return SimpleNamespace(left=left, top=top, right=right, bottom=bottom)


class FakeWindow:
    def __init__(
        self,
        handle: int,
        process_id: int,
        title: str,
        *,
        document_text: str | None = None,
        children: list[FakeWindow] | None = None,
        controls: list[FakeControl] | None = None,
    ) -> None:
        self.handle = handle
        self.element_info = SimpleNamespace(
            process_id=process_id,
            control_type="Window",
            class_name="FixtureWindow",
            automation_id=f"window-{handle}",
            name=title,
        )
        self._title = title
        self._document_text = document_text
        self._children = children or []
        self._controls = controls or []
        self.focused = False
        self.saved: tuple[str, str] | None = None

    def window_text(self) -> str:
        return self._title

    def set_focus(self) -> None:
        self.focused = True

    def capture_as_image(self) -> FakeWindow:
        return self

    def save(self, destination: str, *, format: str) -> None:
        self.saved = (destination, format)

    def wrapper_object(self) -> FakeWindow:
        return self

    def descendants(self, **criteria: str) -> list[object]:
        if self._controls:
            return [control for control in self._controls if control.matches(criteria)]
        if criteria.get("control_type") == "Document" and self._document_text is not None:
            return [SimpleNamespace(window_text=lambda: self._document_text)]
        return []

    def children(self) -> list[FakeWindow]:
        return self._children

    def is_enabled(self) -> bool:
        return True

    def is_visible(self) -> bool:
        return True


class FakeDesktop:
    def __init__(self, windows: list[FakeWindow]) -> None:
        self._windows = windows

    def windows(self, **_: object) -> list[FakeWindow]:
        return self._windows

    def window(self, *, handle: int) -> FakeWindow:
        return next(window for window in self._windows if window.handle == handle)


class SequencedDesktop:
    """Returns one window set per enumeration, repeating the final state."""

    def __init__(self, states: list[list[FakeWindow]]) -> None:
        self._states = states
        self._index = 0

    def windows(self, **_: object) -> list[FakeWindow]:
        state = self._states[min(self._index, len(self._states) - 1)]
        self._index += 1
        return list(state)


class BrokenWindow(FakeWindow):
    def is_enabled(self) -> bool:
        raise RuntimeError("synthetic UIA failure")


def backend_with_windows(
    windows: list[FakeWindow],
    process_paths: dict[int, str],
) -> PywinautoWindowsBackend:
    return backend_with_desktop(FakeDesktop(windows), process_paths)


def backend_with_desktop(
    desktop: object,
    process_paths: dict[int, str],
) -> PywinautoWindowsBackend:
    backend = object.__new__(PywinautoWindowsBackend)
    backend._pywinauto = SimpleNamespace(Desktop=lambda **_: desktop)
    backend._application = SimpleNamespace(
        process_module=lambda process_id: process_paths[process_id]
    )
    backend._keyboard = SimpleNamespace()
    backend._mouse = SimpleNamespace()
    backend._win32clipboard = SimpleNamespace()
    backend._win32con = SimpleNamespace()
    backend._win32gui = SimpleNamespace()
    backend._win32process = SimpleNamespace()
    backend._input_lock = Lock()
    backend._pressed_buttons = set()
    return backend


class RecordingMouse:
    """Fake pywinauto.mouse module that records every injected event."""

    def __init__(self) -> None:
        self.moves: list[tuple[int, int]] = []
        self.clicks: list[tuple[str, tuple[int, int]]] = []
        self.double_clicks: list[tuple[str, tuple[int, int]]] = []
        self.presses: list[tuple[str, tuple[int, int]]] = []
        self.releases: list[tuple[str, tuple[int, int]]] = []
        self.scrolls: list[tuple[tuple[int, int], int]] = []

    def move(self, coords: tuple[int, int]) -> None:
        self.moves.append(coords)

    def click(self, button: str, coords: tuple[int, int]) -> None:
        self.clicks.append((button, coords))

    def double_click(self, button: str, coords: tuple[int, int]) -> None:
        self.double_clicks.append((button, coords))

    def press(self, button: str, coords: tuple[int, int]) -> None:
        self.presses.append((button, coords))

    def release(self, button: str, coords: tuple[int, int]) -> None:
        self.releases.append((button, coords))

    def scroll(self, coords: tuple[int, int], wheel_dist: int) -> None:
        self.scrolls.append((coords, wheel_dist))


def locator(**overrides: object) -> ControlLocator:
    values: dict[str, object] = {"processName": "notepad.exe"}
    values.update(overrides)
    return ControlLocator.model_validate(values)


def test_finds_unique_window_by_process_and_title() -> None:
    windows = [
        FakeWindow(1, 10, "Other"),
        FakeWindow(2, 20, "Untitled - Notepad"),
    ]
    backend = backend_with_windows(
        windows,
        {10: r"C:\Tools\other.exe", 20: r"C:\Windows\notepad.exe"},
    )

    target = backend.find_window("notepad", "Notepad")

    assert target == WindowTarget(2, 20, "notepad", "Untitled - Notepad")


def test_lists_process_windows_for_pin_validation() -> None:
    windows = [
        FakeWindow(1, 10, "Other"),
        FakeWindow(2, 20, "Untitled - Notepad"),
    ]
    backend = backend_with_windows(
        windows,
        {10: r"C:\Tools\other.exe", 20: r"C:\Windows\notepad.exe"},
    )

    assert backend.list_process_windows("notepad") == (
        WindowTarget(2, 20, "notepad", "Untitled - Notepad"),
    )


def test_rejects_missing_and_ambiguous_windows() -> None:
    windows = [
        FakeWindow(1, 10, "Document A - Notepad"),
        FakeWindow(2, 20, "Document B - Notepad"),
    ]
    backend = backend_with_windows(
        windows,
        {10: r"C:\Windows\notepad.exe", 20: r"C:\Windows\notepad.exe"},
    )

    with pytest.raises(DesktopActionFailure, match="TARGET_APP_NOT_FOUND"):
        backend.find_window("calc", None)
    with pytest.raises(DesktopActionFailure, match="MULTIPLE_TARGET_WINDOWS"):
        backend.find_window("notepad", "Notepad")
    # Two document windows in one process must not be silently collapsed into one target.
    with pytest.raises(DesktopActionFailure, match="MULTIPLE_TARGET_WINDOWS"):
        backend.find_window("notepad", None)
    with pytest.raises(DesktopActionFailure, match="TARGET_WINDOW_NOT_FOUND"):
        backend.find_window("notepad", "Missing title")


def test_start_notepad_returns_the_stable_new_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created = FakeWindow(2, 20, "Untitled - Notepad")
    # Before the launch the instance is clean; afterwards the new window keeps existing.
    backend = backend_with_desktop(
        SequencedDesktop([[], [created]]),
        {20: r"C:\Windows\notepad.exe"},
    )
    monkeypatch.setattr(
        subprocess,
        "Popen",
        lambda *_, **__: SimpleNamespace(pid=99),
    )

    assert backend.start_notepad() == WindowTarget(2, 20, "notepad", "Untitled - Notepad")


def test_start_notepad_requires_a_clean_instance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    windows = [FakeWindow(1, 20, "User document - Notepad")]
    backend = backend_with_windows(windows, {20: r"C:\Windows\notepad.exe"})
    launched: list[int] = []

    def fake_popen(*_: object, **__: object) -> SimpleNamespace:
        launched.append(1)
        return SimpleNamespace(pid=99)

    monkeypatch.setattr(subprocess, "Popen", fake_popen)

    with pytest.raises(DesktopActionFailure, match="NOTEPAD_WINDOWS_ALREADY_OPEN"):
        backend.start_notepad()
    # A pre-existing instance is never reused, and no process is started either.
    assert launched == []


def test_start_notepad_does_not_accept_a_transient_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    transient = FakeWindow(2, 20, "Untitled - Notepad")
    backend = backend_with_desktop(
        SequencedDesktop([[], [transient], []]),
        {20: r"C:\Windows\notepad.exe"},
    )
    monkeypatch.setattr(
        subprocess,
        "Popen",
        lambda *_, **__: SimpleNamespace(pid=99),
    )
    monkeypatch.setattr(windows_backend_module, "NEW_WINDOW_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(windows_backend_module, "NEW_WINDOW_POLL_INTERVAL_SECONDS", 0.0)

    with pytest.raises(DesktopActionFailure, match="NOTEPAD_WINDOW_NOT_FOUND"):
        backend.start_notepad()


def test_start_notepad_ignores_a_window_without_a_title(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    untitled = FakeWindow(2, 20, "")
    backend = backend_with_desktop(
        SequencedDesktop([[], [untitled]]),
        {20: r"C:\Windows\notepad.exe"},
    )
    monkeypatch.setattr(
        subprocess,
        "Popen",
        lambda *_, **__: SimpleNamespace(pid=99),
    )
    monkeypatch.setattr(windows_backend_module, "NEW_WINDOW_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(windows_backend_module, "NEW_WINDOW_POLL_INTERVAL_SECONDS", 0.0)

    with pytest.raises(DesktopActionFailure, match="NOTEPAD_WINDOW_NOT_FOUND"):
        backend.start_notepad()


def test_start_notepad_rejects_ambiguous_new_windows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = backend_with_desktop(
        SequencedDesktop(
            [
                [],
                [
                    FakeWindow(2, 20, "First - Notepad"),
                    FakeWindow(3, 20, "Second - Notepad"),
                ],
            ]
        ),
        {20: r"C:\Windows\notepad.exe"},
    )
    monkeypatch.setattr(
        subprocess,
        "Popen",
        lambda *_, **__: SimpleNamespace(pid=99),
    )

    with pytest.raises(DesktopActionFailure, match="NOTEPAD_WINDOW_AMBIGUOUS"):
        backend.start_notepad()


def test_activates_checks_foreground_sends_keys_and_captures(tmp_path: Path) -> None:
    window = FakeWindow(2, 20, "Untitled - Notepad", document_text="fixture text")
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    backend._win32gui = SimpleNamespace(GetForegroundWindow=lambda: 2)
    backend._win32process = SimpleNamespace(GetWindowThreadProcessId=lambda _: (99, 20))
    sent: list[tuple[str, float, bool]] = []
    backend._keyboard = SimpleNamespace(
        send_keys=lambda keys, pause, vk_packet: sent.append((keys, pause, vk_packet))
    )
    target = WindowTarget(2, 20, "notepad", "Untitled - Notepad")
    destination = tmp_path / "capture.png"

    backend.activate(target)
    backend.send_keys("^a")
    backend.capture_window(target, destination)

    assert window.focused
    assert backend.is_foreground(target)
    assert sent == [("^a", 0.05, False)]
    assert window.saved == (str(destination), "PNG")
    assert backend.read_document_text(target) == "fixture text"


def test_clipboard_is_closed_when_setting_text_fails() -> None:
    backend = backend_with_windows([], {})
    calls: list[str] = []

    def fail_to_set(*_: object) -> None:
        raise RuntimeError("clipboard busy")

    backend._win32clipboard = SimpleNamespace(
        OpenClipboard=lambda: calls.append("open"),
        EmptyClipboard=lambda: calls.append("empty"),
        SetClipboardText=fail_to_set,
        CloseClipboard=lambda: calls.append("close"),
    )
    backend._win32con = SimpleNamespace(CF_UNICODETEXT=13)

    with pytest.raises(RuntimeError, match="clipboard busy"):
        backend.set_clipboard_text("fixture")

    assert calls == ["open", "empty", "close"]


def test_release_inputs_injects_nothing_when_no_modifier_is_held(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = backend_with_windows([], {})
    key_events: list[tuple[int, int, int, int]] = []
    mouse_events: list[tuple[int, int, int, int, int]] = []

    def keybd_event(first: int, second: int, third: int, fourth: int) -> None:
        key_events.append((first, second, third, fourth))

    def mouse_event(first: int, second: int, third: int, fourth: int, fifth: int) -> None:
        mouse_events.append((first, second, third, fourth, fifth))

    user32 = SimpleNamespace(
        keybd_event=keybd_event,
        mouse_event=mouse_event,
        GetAsyncKeyState=lambda virtual_key: 0,
    )
    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=user32), raising=False)

    backend.release_inputs()

    # An unmatched key-up is not a release either: in Windows 11 Notepad it costs the editor
    # its keyboard focus, so the next action's Ctrl+A/Ctrl+V never reaches the document even
    # though the window still reports itself as the foreground window.
    assert key_events == []
    # No button is held down, and an unmatched button-up pops context menus in WinUI apps.
    assert mouse_events == []


@pytest.mark.parametrize("down_value", [0x8000, -32768])
def test_release_inputs_releases_only_the_modifiers_that_are_held(
    monkeypatch: pytest.MonkeyPatch,
    down_value: int,
) -> None:
    """GetAsyncKeyState returns a SHORT; ctypes may surface it sign-extended."""

    backend = backend_with_windows([], {})
    held = {0x11}
    released: list[int] = []

    def get_async_key_state(virtual_key: int) -> int:
        return down_value if virtual_key in held else 0

    def keybd_event(virtual_key: int, *rest: int) -> None:
        released.append(virtual_key)
        held.discard(virtual_key)

    user32 = SimpleNamespace(
        keybd_event=keybd_event,
        mouse_event=lambda *_: None,
        GetAsyncKeyState=get_async_key_state,
    )
    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=user32), raising=False)

    backend.release_inputs()
    # A second release must not inject another unmatched key-up event.
    backend.release_inputs()

    assert released == [0x11]


def test_release_inputs_releases_exactly_the_held_buttons(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = backend_with_windows([], {})
    mouse_events: list[tuple[int, int, int, int, int]] = []
    user32 = SimpleNamespace(
        keybd_event=lambda *_: None,
        mouse_event=lambda *event: mouse_events.append(event),
        GetAsyncKeyState=lambda virtual_key: 0,
    )
    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=user32), raising=False)
    backend._pressed_buttons = {"left"}

    backend.release_inputs()
    # A second release must not inject another unmatched button-up event.
    backend.release_inputs()

    assert mouse_events == [(0x0004, 0, 0, 0, 0)]


def test_locates_a_window_when_no_control_matcher_is_given() -> None:
    window = FakeWindow(2, 20, "Untitled - Notepad")
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    backend._win32gui = SimpleNamespace(
        GetWindowRect=lambda handle: (100, 200, 500, 700),
    )
    target = WindowTarget(2, 20, "notepad", "Untitled - Notepad")

    assert backend.window_bounds(target) == ElementBounds(left=100, top=200, width=400, height=500)
    assert backend.locate_control(target, locator()) == ElementBounds(
        left=100,
        top=200,
        width=400,
        height=500,
    )


def test_locates_controls_by_semantic_criteria() -> None:
    document = FakeControl(
        control_type="Document",
        auto_id="TextEditor",
        name="Text editor",
        bounds=(110, 240, 610, 540),
    )
    window = FakeWindow(2, 20, "Untitled - Notepad", controls=[document])
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    target = WindowTarget(2, 20, "notepad", "Untitled - Notepad")

    assert backend.locate_control(
        target,
        locator(controlType="document", automationId="texteditor"),
    ) == ElementBounds(left=110, top=240, width=500, height=300)
    assert backend.locate_control(target, locator(name="Text editor")) == ElementBounds(
        left=110,
        top=240,
        width=500,
        height=300,
    )


def test_rejects_missing_ambiguous_and_out_of_range_controls() -> None:
    first = FakeControl(name="Save", bounds=(0, 0, 10, 10))
    second = FakeControl(name="Save", bounds=(20, 20, 30, 30))
    hidden = FakeControl(name="Hidden", bounds=(0, 0, 5, 5), visible=False)
    window = FakeWindow(2, 20, "Untitled - Notepad", controls=[first, second, hidden])
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    target = WindowTarget(2, 20, "notepad", "Untitled - Notepad")

    with pytest.raises(DesktopActionFailure, match="UI_ELEMENT_AMBIGUOUS"):
        backend.locate_control(target, locator(name="Save"))
    assert backend.locate_control(target, locator(name="Save", index=1)).left == 20
    with pytest.raises(DesktopActionFailure, match="UI_ELEMENT_NOT_FOUND"):
        backend.locate_control(target, locator(name="Save", index=2))
    # Invisible controls are never click targets.
    with pytest.raises(DesktopActionFailure, match="UI_ELEMENT_NOT_FOUND"):
        backend.locate_control(target, locator(name="Hidden"))
    with pytest.raises(DesktopActionFailure, match="UI_ELEMENT_NOT_FOUND"):
        backend.locate_control(target, locator(controlType="Slider"))


def test_mouse_events_are_injected_through_pywinauto() -> None:
    window = FakeWindow(2, 20, "Untitled - Notepad")
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    mouse = RecordingMouse()
    backend._mouse = mouse

    backend.mouse_move(ScreenPoint(x=10, y=20))
    backend.mouse_click(ScreenPoint(x=30, y=40), button=MouseButton.RIGHT, click_count=1)
    backend.mouse_click(ScreenPoint(x=50, y=60), button=MouseButton.LEFT, click_count=2)
    backend.mouse_scroll(ScreenPoint(x=70, y=80), vertical_delta=-3)
    backend.mouse_drag(
        ScreenPoint(x=90, y=100),
        ScreenPoint(x=110, y=120),
        button=MouseButton.MIDDLE,
    )

    assert mouse.moves == [(10, 20), (90, 100), (97, 107), (103, 113), (110, 120)]
    assert mouse.clicks == [("right", (30, 40))]
    assert mouse.double_clicks == [("left", (50, 60))]
    assert mouse.scrolls == [((70, 80), -3)]
    assert mouse.presses == [("middle", (90, 100))]
    assert mouse.releases == [("middle", (110, 120))]
    assert backend._pressed_buttons == set()


def test_drag_does_not_release_a_button_an_emergency_stop_already_released() -> None:
    window = FakeWindow(2, 20, "Untitled - Notepad")
    backend = backend_with_windows([window], {20: r"C:\Windows\notepad.exe"})
    mouse = RecordingMouse()
    backend._mouse = mouse

    def release_during_press(button: str, coords: tuple[int, int]) -> None:
        backend.release_inputs()

    mouse.press = release_during_press  # type: ignore[method-assign]
    backend.mouse_drag(
        ScreenPoint(x=90, y=100),
        ScreenPoint(x=110, y=120),
        button=MouseButton.LEFT,
    )

    assert mouse.releases == []
    assert backend._pressed_buttons == set()


def test_click_rejects_an_unsupported_click_count() -> None:
    backend = backend_with_windows([], {})
    backend._mouse = RecordingMouse()

    with pytest.raises(ValueError, match="click count"):
        backend.mouse_click(ScreenPoint(x=1, y=2), button=MouseButton.LEFT, click_count=3)


def test_reads_cursor_position_and_display_profile(monkeypatch: pytest.MonkeyPatch) -> None:
    backend = backend_with_windows([], {})
    backend._win32gui = SimpleNamespace(
        GetCursorPos=lambda: (640, 480),
        GetWindowRect=lambda handle: (0, 0, 1920, 1080),
    )
    user32 = SimpleNamespace(
        GetSystemMetrics=lambda index: 1920 if index == 0 else 1080,
        GetDpiForSystem=lambda: 96,
    )
    monkeypatch.setattr(ctypes, "windll", SimpleNamespace(user32=user32), raising=False)

    assert backend.cursor_position() == ScreenPoint(x=640, y=480)
    assert backend.display_profile() == DisplayProfile(width=1920, height=1080, dpi=96)
    assert backend.window_bounds(WindowTarget(1, 20, "notepad", "Notepad")) == ElementBounds(
        left=0,
        top=0,
        width=1920,
        height=1080,
    )


def test_collects_bounded_control_tree() -> None:
    leaf = FakeWindow(3, 20, "Leaf")
    child = FakeWindow(2, 20, "Child", children=[leaf])
    root = FakeWindow(1, 20, "Root", children=[child])
    backend = backend_with_windows([root], {20: r"C:\Tools\wechat.exe"})
    target = WindowTarget(1, 20, "wechat", "Root")

    nodes, truncated = backend.collect_control_tree(target, maximum_nodes=2)

    assert [(node.depth, node.name) for node in nodes] == [(0, "Root"), (1, "Child")]
    assert truncated

    with pytest.raises(ValueError, match="positive"):
        backend.collect_control_tree(target, maximum_nodes=0)


def test_marks_control_tree_incomplete_when_child_read_fails() -> None:
    broken = BrokenWindow(2, 20, "Broken")
    root = FakeWindow(1, 20, "Root", children=[broken])
    backend = backend_with_windows([root], {20: r"C:\Tools\wechat.exe"})

    nodes, truncated = backend.collect_control_tree(
        WindowTarget(1, 20, "wechat", "Root"),
        maximum_nodes=10,
    )

    assert [node.name for node in nodes] == ["Root"]
    assert truncated


class RecordingChatKeyboard:
    """Fake pywinauto.keyboard that turns a paste into text on the focused control."""

    def __init__(self, controls: list[FakeControl]) -> None:
        self._controls = controls
        self._clipboard = ""
        self.paste_works = True
        self.keys: list[str] = []

    def set_clipboard(self, text: str) -> None:
        self._clipboard = text

    def send_keys(self, keys: str, pause: float = 0.0, vk_packet: bool = False) -> None:
        self.keys.append(keys)
        if keys != "^v" or not self.paste_works:
            return
        for control in self._controls:
            if control.has_keyboard_focus():
                control.receive_text(self._clipboard)


def chat_backend(
    monkeypatch: pytest.MonkeyPatch,
    controls: list[FakeControl],
) -> tuple[PywinautoWindowsBackend, RecordingChatKeyboard]:
    window = FakeWindow(7, 70, "微信", controls=controls)
    backend = backend_with_windows([window], {70: r"C:\Program Files\Weixin\Weixin.exe"})
    backend._win32gui = SimpleNamespace(GetForegroundWindow=lambda: 7)
    backend._win32process = SimpleNamespace(GetWindowThreadProcessId=lambda _: (99, 70))
    keyboard = RecordingChatKeyboard(controls)
    backend._keyboard = keyboard
    monkeypatch.setattr(backend, "set_clipboard_text", keyboard.set_clipboard)
    monkeypatch.setattr(windows_backend_module, "CHAT_INPUT_FOCUS_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(windows_backend_module, "CHAT_INPUT_FOCUS_POLL_SECONDS", 0.001)
    monkeypatch.setattr(windows_backend_module, "CHAT_INPUT_TEXT_TIMEOUT_SECONDS", 0.01)
    return backend, keyboard


def test_send_chat_text_prefers_chat_input_automation_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search = FakeControl(control_type="Edit", class_name="mmui::XValidatorTextEdit")
    chat = FakeControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
    )
    backend, keyboard = chat_backend(monkeypatch, [search, chat])

    backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "【HOS-SPIKE】01-abcdef")

    assert chat.get_value() == "【HOS-SPIKE】01-abcdef"
    assert search.get_value() == ""
    assert keyboard.keys == ["^v", "{ENTER}"]


def test_send_chat_text_skips_search_box_without_automation_id(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search = FakeControl(control_type="Edit", class_name="mmui::XValidatorTextEdit")
    chat = FakeControl(control_type="Edit", class_name="mmui::ChatInputField")
    backend, keyboard = chat_backend(monkeypatch, [search, chat])

    backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert chat.get_value() == "hello"
    assert search.get_value() == ""
    assert keyboard.keys == ["^v", "{ENTER}"]


def test_send_chat_text_fails_closed_without_a_chat_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    search = FakeControl(control_type="Edit", class_name="mmui::XValidatorTextEdit")
    backend, keyboard = chat_backend(monkeypatch, [search])

    with pytest.raises(DesktopActionFailure, match="UI_ELEMENT_NOT_FOUND"):
        backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert keyboard.keys == []


def test_send_chat_text_clicks_when_set_focus_does_not_take(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = FakeControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
        focus_on_set=False,
        focus_on_click=True,
    )
    backend, keyboard = chat_backend(monkeypatch, [chat])

    backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert chat.set_focus_calls == 1
    assert chat.click_calls == 1
    assert keyboard.keys == ["^v", "{ENTER}"]


def test_send_chat_text_fails_closed_when_input_cannot_be_focused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = FakeControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
        focus_on_set=False,
        focus_on_click=False,
    )
    backend, keyboard = chat_backend(monkeypatch, [chat])

    with pytest.raises(DesktopActionFailure, match="CHAT_INPUT_NOT_FOCUSED"):
        backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert keyboard.keys == []


def test_send_chat_text_does_not_press_enter_when_paste_is_not_verified(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = FakeControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
    )
    backend, keyboard = chat_backend(monkeypatch, [chat])
    keyboard.paste_works = False

    with pytest.raises(DesktopActionFailure, match="CHAT_INPUT_VERIFICATION_FAILED"):
        backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert keyboard.keys == ["^v"]


def test_send_chat_text_rejects_a_background_window(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = FakeControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
    )
    backend, keyboard = chat_backend(monkeypatch, [chat])
    backend._win32gui = SimpleNamespace(GetForegroundWindow=lambda: 99)

    with pytest.raises(DesktopActionFailure, match="TARGET_WINDOW_MISMATCH"):
        backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert keyboard.keys == []


class ValueUnsupportedControl(FakeControl):
    """Edit control that exposes only the Text pattern, not ValuePattern."""

    def get_value(self) -> str:
        raise RuntimeError("ValuePattern unavailable")


def test_send_chat_text_falls_back_to_text_pattern(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chat = ValueUnsupportedControl(
        control_type="Edit",
        class_name="mmui::ChatInputField",
        auto_id="chat_input_field",
    )
    backend, keyboard = chat_backend(monkeypatch, [chat])

    backend.send_chat_text(WindowTarget(7, 70, "weixin", "微信"), "hello")

    assert chat.texts() == ["hello"]
    assert keyboard.keys == ["^v", "{ENTER}"]


class NullCaptureWindow(FakeWindow):
    """Window whose pywinauto capture_as_image() returns None."""

    def capture_as_image(self) -> None:  # type: ignore[override]
        return None


def test_capture_window_png_handles_minimized_blank_and_rect_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from PIL import Image, ImageGrab

    window = NullCaptureWindow(8, 80, "微信")
    backend = backend_with_windows([window], {80: r"C:\Program Files\Tencent\Weixin\Weixin.exe"})
    target = WindowTarget(8, 80, "weixin", "微信")

    backend._win32gui = SimpleNamespace(IsIconic=lambda _hwnd: True)
    with pytest.raises(DesktopActionFailure, match="TARGET_WINDOW_MINIMIZED"):
        backend.capture_window_png(target)

    backend._win32gui = SimpleNamespace(
        IsIconic=lambda _hwnd: False,
        GetWindowRect=lambda _hwnd: (0, 0, 0, 0),
    )
    with pytest.raises(DesktopActionFailure, match="CAPTURE_IMAGE_BLANK"):
        backend.capture_window_png(target)

    captured_boxes: list[tuple[int, int, int, int]] = []

    def fake_grab(
        *,
        bbox: tuple[int, int, int, int],
        all_screens: bool = False,
    ) -> Image.Image:
        assert all_screens is True
        captured_boxes.append(bbox)
        return Image.new("RGB", (400, 300), (245, 245, 245))

    monkeypatch.setattr(ImageGrab, "grab", fake_grab)
    backend._win32gui = SimpleNamespace(
        IsIconic=lambda _hwnd: False,
        GetWindowRect=lambda _hwnd: (100, 100, 500, 400),
    )
    png_bytes = backend.capture_window_png(target)
    assert captured_boxes == [(100, 100, 500, 400)]
    assert png_bytes.startswith(b"\x89PNG")


def test_send_chat_text_at_point_clicks_pastes_and_checks_foreground() -> None:
    backend = backend_with_windows([FakeWindow(9, 90, "微信")], {90: r"C:\Weixin.exe"})
    target = WindowTarget(9, 90, "weixin", "微信")
    foreground_states = [True, True, True]
    backend._win32gui = SimpleNamespace(
        GetForegroundWindow=lambda: 9 if foreground_states.pop(0) else 999
    )
    backend._win32process = SimpleNamespace(GetWindowThreadProcessId=lambda _hwnd: (1, 90))
    clicks: list[tuple[tuple[int, int], str]] = []
    backend._mouse = SimpleNamespace(
        click=lambda button, coords: clicks.append((coords, button)),
    )
    clipboard: list[str] = []
    backend._win32clipboard = SimpleNamespace(
        OpenClipboard=lambda: None,
        EmptyClipboard=lambda: None,
        SetClipboardText=lambda text, _fmt: clipboard.append(text),
        CloseClipboard=lambda: None,
    )
    backend._win32con = SimpleNamespace(CF_UNICODETEXT=13)
    keys: list[str] = []
    backend._keyboard = SimpleNamespace(send_keys=lambda k, **_kw: keys.append(k))

    backend.send_chat_text_at_point(target, ScreenPoint(600, 900), "视觉回复成功")
    assert clicks == [((600, 900), "left")]
    assert clipboard == ["视觉回复成功"]
    assert keys == ["^v", "{ENTER}"]

    backend._win32gui = SimpleNamespace(GetForegroundWindow=lambda: 999)
    with pytest.raises(DesktopActionFailure, match="TARGET_WINDOW_MISMATCH"):
        backend.send_chat_text_at_point(target, ScreenPoint(600, 900), "blocked")


def test_activate_falls_back_to_win32_and_attach_thread_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    window = FakeWindow(10, 100, "微信")
    backend = backend_with_windows([window], {100: r"C:\Weixin.exe"})
    target = WindowTarget(10, 100, "weixin", "微信")

    fg_holder = {"hwnd": 777}
    show_calls: list[tuple[int, int]] = []
    top_calls: list[int] = []
    set_fg_calls: list[int] = []

    def on_set_fg(hwnd: int) -> None:
        set_fg_calls.append(hwnd)
        fg_holder["hwnd"] = hwnd

    backend._win32gui = SimpleNamespace(
        GetForegroundWindow=lambda: fg_holder["hwnd"],
        IsIconic=lambda _hwnd: False,
        ShowWindow=lambda hwnd, cmd: show_calls.append((hwnd, cmd)),
        BringWindowToTop=lambda hwnd: top_calls.append(hwnd),
        SetForegroundWindow=on_set_fg,
    )
    backend._win32process = SimpleNamespace(
        GetWindowThreadProcessId=lambda hwnd: (500, 100 if hwnd == 10 else 999)
    )

    backend.activate(target)
    assert show_calls == [(10, 5)]
    assert top_calls == [10]
    assert set_fg_calls == [10]
    assert backend.is_foreground(target) is True

    # Simulate Windows foreground lock requiring AttachThreadInput attach + detach
    fg_holder["hwnd"] = 777
    attach_calls: list[tuple[int, int, bool]] = []
    attempt = {"count": 0}

    def blocked_then_ok_set_fg(hwnd: int) -> None:
        attempt["count"] += 1
        if attempt["count"] >= 2:
            fg_holder["hwnd"] = hwnd

    def fake_attach(cur: int, fg: int, flag: bool) -> int:
        attach_calls.append((cur, fg, flag))
        return 1

    backend._win32gui.SetForegroundWindow = blocked_then_ok_set_fg
    monkeypatch.setattr(
        ctypes,
        "windll",
        SimpleNamespace(
            kernel32=SimpleNamespace(GetCurrentThreadId=lambda: 1234),
            user32=SimpleNamespace(AttachThreadInput=fake_attach),
        ),
        raising=False,
    )

    backend.activate(target)
    assert attach_calls == [(1234, 500, True), (1234, 500, False)]
    assert backend.is_foreground(target) is True
