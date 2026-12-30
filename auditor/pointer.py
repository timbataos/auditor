"""Mouse button state polling for click events (never the keyboard).

Windows: GetAsyncKeyState on the three mouse-button virtual keys only.
X11: XQueryPointer button mask. Elsewhere: unsupported (no clicks logged).
The cursor position itself comes from Qt (QCursor.pos()).
"""

from __future__ import annotations

import ctypes
import ctypes.util
import sys

LEFT, RIGHT, MIDDLE = 1, 2, 4
BUTTON_NAMES = {LEFT: "left", RIGHT: "right", MIDDLE: "middle"}
# The only virtual keys Auditor ever queries on Windows: mouse buttons.
WIN_MOUSE_VKS = {LEFT: 0x01, RIGHT: 0x02, MIDDLE: 0x04}


class ButtonPoller:
    supported = False

    def buttons(self) -> int:
        return 0

    def close(self) -> None: ...


class WindowsButtons(ButtonPoller):
    supported = True

    def __init__(self):
        self._user32 = ctypes.windll.user32  # type: ignore[attr-defined]

    def buttons(self) -> int:
        mask = 0
        for bit, vk in WIN_MOUSE_VKS.items():
            if self._user32.GetAsyncKeyState(vk) & 0x8000:
                mask |= bit
        return mask


class X11Buttons(ButtonPoller):
    def __init__(self):
        path = ctypes.util.find_library("X11")
        self._dpy = None
        if not path:
            return
        x = ctypes.CDLL(path)
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        u = ctypes.c_ulong
        i = ctypes.c_int
        x.XQueryPointer.argtypes = [ctypes.c_void_p, u, ctypes.POINTER(u), ctypes.POINTER(u),
                                    ctypes.POINTER(i), ctypes.POINTER(i), ctypes.POINTER(i),
                                    ctypes.POINTER(i), ctypes.POINTER(ctypes.c_uint)]
        x.XCloseDisplay.argtypes = [ctypes.c_void_p]
        self._x = x
        self._dpy = x.XOpenDisplay(None)
        if self._dpy:
            self._root = x.XDefaultRootWindow(self._dpy)
            self.supported = True

    def buttons(self) -> int:
        if not self._dpy:
            return 0
        u, i = ctypes.c_ulong, ctypes.c_int
        r, c = u(), u()
        rx, ry, wx, wy = i(), i(), i(), i()
        mask = ctypes.c_uint()
        self._x.XQueryPointer(self._dpy, self._root, ctypes.byref(r), ctypes.byref(c), ctypes.byref(rx),
                              ctypes.byref(ry), ctypes.byref(wx), ctypes.byref(wy), ctypes.byref(mask))
        m = mask.value
        return (LEFT if m & (1 << 8) else 0) | (MIDDLE if m & (1 << 9) else 0) | (RIGHT if m & (1 << 10) else 0)

    def close(self) -> None:
        if self._dpy:
            self._x.XCloseDisplay(self._dpy)
            self._dpy = None


def create_poller(kind: str) -> ButtonPoller:
    try:
        if kind == "windows" and sys.platform == "win32":
            return WindowsButtons()
        if kind == "x11":
            return X11Buttons()
    except Exception:
        pass
    return ButtonPoller()


class ClickDetector:
    """Turns successive button masks into press events."""

    def __init__(self):
        self.prev = 0

    def update(self, mask: int) -> list[str]:
        pressed = mask & ~self.prev
        self.prev = mask
        return [BUTTON_NAMES[b] for b in (LEFT, RIGHT, MIDDLE) if pressed & b]
