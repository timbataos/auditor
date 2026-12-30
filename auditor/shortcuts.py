"""Global shortcuts: parsing plus Windows (RegisterHotKey) and X11 (XGrabKey)
backends.

Privacy: both backends ask the OS for *only* the configured combinations.
No keyboard hook is installed and no other key is ever seen by Auditor.
Every combination must include Ctrl, Alt or Win/Super so that ordinary
typing can never trigger or be captured by it.
"""

from __future__ import annotations

import ctypes
import ctypes.util
import sys
import threading
from dataclasses import dataclass
from typing import Callable

MODIFIERS = {"ctrl": "ctrl", "control": "ctrl", "alt": "alt", "shift": "shift",
             "meta": "meta", "win": "meta", "super": "meta", "cmd": "meta"}
SPECIAL = {"space": ("space", 0x20), "pause": ("Pause", 0x13), "insert": ("Insert", 0x2D),
           "home": ("Home", 0x24), "end": ("End", 0x23), "pgup": ("Prior", 0x21),
           "pageup": ("Prior", 0x21), "pgdown": ("Next", 0x22), "pagedown": ("Next", 0x22),
           "print": ("Print", 0x2C), "scrolllock": ("Scroll_Lock", 0x91)}


class ShortcutError(ValueError):
    pass


@dataclass(frozen=True)
class Combo:
    mods: frozenset
    key: str  # canonical: "A".."Z", "0".."9", "F1".."F24", or SPECIAL key

    def __str__(self) -> str:
        order = [m for m in ("ctrl", "alt", "shift", "meta") if m in self.mods]
        names = {"ctrl": "Ctrl", "alt": "Alt", "shift": "Shift", "meta": "Meta"}
        return "+".join([names[m] for m in order] + [self.key])


def parse(text: str) -> Combo:
    parts = [p.strip() for p in text.replace(" ", "").split("+") if p.strip()]
    if not parts:
        raise ShortcutError("empty shortcut")
    mods, key = set(), None
    for p in parts:
        low = p.lower()
        if low in MODIFIERS:
            mods.add(MODIFIERS[low])
        elif key is None:
            key = p
        else:
            raise ShortcutError(f"more than one key in {text!r}")
    if key is None:
        raise ShortcutError(f"no key in {text!r}")
    low = key.lower()
    if len(key) == 1 and key.isalnum() and key.isascii():
        key = key.upper()
    elif low.startswith("f") and low[1:].isdigit() and 1 <= int(low[1:]) <= 24:
        key = f"F{int(low[1:])}"
    elif low in SPECIAL:
        key = low.capitalize()
    else:
        raise ShortcutError(f"unsupported key {key!r}")
    if not mods & {"ctrl", "alt", "meta"} and not key.startswith("F"):
        raise ShortcutError("a shortcut needs Ctrl, Alt or Win (or use an F-key)")
    return Combo(frozenset(mods), key)


def _special(key: str) -> tuple[str, int] | None:
    return SPECIAL.get(key.lower())


def to_windows(c: Combo) -> tuple[int, int]:
    MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN, MOD_NOREPEAT = 1, 2, 4, 8, 0x4000
    mods = MOD_NOREPEAT
    mods |= MOD_ALT if "alt" in c.mods else 0
    mods |= MOD_CONTROL if "ctrl" in c.mods else 0
    mods |= MOD_SHIFT if "shift" in c.mods else 0
    mods |= MOD_WIN if "meta" in c.mods else 0
    if len(c.key) == 1:
        vk = ord(c.key)
    elif c.key.startswith("F"):
        vk = 0x70 + int(c.key[1:]) - 1
    else:
        vk = _special(c.key)[1]
    return mods, vk


def to_x11(c: Combo) -> tuple[int, str]:
    ShiftMask, ControlMask, Mod1Mask, Mod4Mask = 1, 4, 8, 64
    mask = 0
    mask |= ShiftMask if "shift" in c.mods else 0
    mask |= ControlMask if "ctrl" in c.mods else 0
    mask |= Mod1Mask if "alt" in c.mods else 0
    mask |= Mod4Mask if "meta" in c.mods else 0
    if len(c.key) == 1:
        sym = c.key.lower()
    elif c.key.startswith("F"):
        sym = c.key
    else:
        sym = _special(c.key)[0]
    return mask, sym


# ------------------------------------------------------------- backends
class Debounce:
    """X11 repeats KeyPress while a grabbed key is held (Windows has
    MOD_NOREPEAT). Ignore the same action again within `window` seconds."""

    def __init__(self, window: float = 0.4, clock=None):
        import time

        self.window = window
        self.clock = clock or time.monotonic
        self._last: dict[str, float] = {}

    def accept(self, action: str) -> bool:
        now = self.clock()
        last = self._last.get(action)
        self._last[action] = now
        return last is None or now - last >= self.window


class HotkeyBackend:
    supported = False

    def __init__(self, bindings: dict[str, str], callback: Callable[[str], None]):
        self.callback = callback
        self.debounce = Debounce()
        self.errors: dict[str, str] = {}
        self.combos: dict[str, Combo] = {}
        for action, text in bindings.items():
            if not text:
                continue
            try:
                self.combos[action] = parse(text)
            except ShortcutError as exc:
                self.errors[action] = str(exc)

    def start(self) -> None: ...
    def stop(self) -> None: ...


class NullHotkeys(HotkeyBackend):
    supported = False


class WindowsHotkeys(HotkeyBackend):
    supported = True
    WM_HOTKEY, WM_QUIT = 0x0312, 0x0012

    def start(self) -> None:
        self._ready = threading.Event()
        self._thread = threading.Thread(target=self._run, name="auditor-hotkeys", daemon=True)
        self._thread.start()
        self._ready.wait(3)

    def _run(self) -> None:
        from ctypes import wintypes

        user32 = ctypes.windll.user32  # type: ignore[attr-defined]
        kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        self._tid = kernel32.GetCurrentThreadId()
        ids = {}
        for i, (action, combo) in enumerate(self.combos.items(), start=1):
            mods, vk = to_windows(combo)
            if user32.RegisterHotKey(None, i, mods, vk):
                ids[i] = action
            else:
                self.errors[action] = f"{combo} is already used by another program"
        self._ready.set()
        msg = wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            if msg.message == self.WM_HOTKEY and msg.wParam in ids:
                self.callback(ids[msg.wParam])
        for i in ids:
            user32.UnregisterHotKey(None, i)

    def stop(self) -> None:
        if getattr(self, "_tid", None):
            ctypes.windll.user32.PostThreadMessageW(self._tid, self.WM_QUIT, 0, 0)  # type: ignore[attr-defined]
            self._thread.join(2)


class X11Hotkeys(HotkeyBackend):
    supported = True
    KeyPress = 2
    LockMask, Mod2Mask = 2, 16  # CapsLock, NumLock variants must be grabbed too

    def start(self) -> None:
        path = ctypes.util.find_library("X11")
        if not path:
            self.errors["*"] = "libX11 not found"
            return
        x = ctypes.CDLL(path)
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XDefaultRootWindow.restype = ctypes.c_ulong
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XStringToKeysym.restype = ctypes.c_ulong
        x.XStringToKeysym.argtypes = [ctypes.c_char_p]
        x.XKeysymToKeycode.restype = ctypes.c_ubyte
        x.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
        x.XGrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong,
                               ctypes.c_int, ctypes.c_int, ctypes.c_int]
        x.XUngrabKey.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong]
        x.XPending.argtypes = [ctypes.c_void_p]
        x.XNextEvent.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x.XConnectionNumber.argtypes = [ctypes.c_void_p]
        x.XCloseDisplay.argtypes = [ctypes.c_void_p]
        self._x = x
        dpy = x.XOpenDisplay(None)
        if not dpy:
            self.errors["*"] = "cannot open X display"
            return
        self._dpy = dpy
        self._root = x.XDefaultRootWindow(dpy)
        # Capture async BadAccess errors (combo grabbed by another app).
        self._grab_failed = False
        HANDLER = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)

        def on_error(_d, _e):
            self._grab_failed = True
            return 0

        self._handler = HANDLER(on_error)
        x.XSetErrorHandler.restype = ctypes.c_void_p
        x.XSetErrorHandler.argtypes = [HANDLER]
        old = x.XSetErrorHandler(self._handler)
        self._grabs: dict[tuple[int, int], str] = {}
        for action, combo in self.combos.items():
            mask, sym = to_x11(combo)
            keycode = x.XKeysymToKeycode(dpy, x.XStringToKeysym(sym.encode()))
            if not keycode:
                self.errors[action] = f"no key for {combo}"
                continue
            self._grab_failed = False
            for extra in (0, self.LockMask, self.Mod2Mask, self.LockMask | self.Mod2Mask):
                x.XGrabKey(dpy, keycode, mask | extra, self._root, 0, 1, 1)
            x.XSync(dpy, 0)
            if self._grab_failed:
                # Release any lock-key variants that did succeed.
                for extra in (0, self.LockMask, self.Mod2Mask, self.LockMask | self.Mod2Mask):
                    x.XUngrabKey(dpy, keycode, mask | extra, self._root)
                x.XSync(dpy, 0)
                self.errors[action] = f"{combo} is already used by another program"
                continue
            self._grabs[(keycode, mask)] = action
        x.XSetErrorHandler(ctypes.cast(old, HANDLER) if old else ctypes.cast(None, HANDLER))
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="auditor-hotkeys", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        import select

        x, dpy = self._x, self._dpy
        fd = x.XConnectionNumber(dpy)
        buf = ctypes.create_string_buffer(256)  # XEvent is 192 bytes on 64-bit
        ignore = ~(self.LockMask | self.Mod2Mask)
        while not self._stop.is_set():
            if not x.XPending(dpy):
                select.select([fd], [], [], 0.25)
                continue
            x.XNextEvent(dpy, buf)
            etype = ctypes.c_int.from_buffer(buf, 0).value
            if etype != self.KeyPress:
                continue
            # XKeyEvent layout (LP64): state @80, keycode @84
            state = ctypes.c_uint.from_buffer(buf, 80).value & ignore & 0xFF
            keycode = ctypes.c_uint.from_buffer(buf, 84).value
            action = self._grabs.get((keycode, state))
            if action and self.debounce.accept(action):
                self.callback(action)

    def stop(self) -> None:
        if getattr(self, "_thread", None):
            self._stop.set()
            self._thread.join(2)
        if getattr(self, "_dpy", None):
            for (keycode, mask) in self._grabs:
                for extra in (0, self.LockMask, self.Mod2Mask, self.LockMask | self.Mod2Mask):
                    self._x.XUngrabKey(self._dpy, keycode, mask | extra, self._root)
            self._x.XCloseDisplay(self._dpy)
            self._dpy = None


def create_backend(kind: str, bindings: dict[str, str], callback: Callable[[str], None]) -> HotkeyBackend:
    if kind == "windows" and sys.platform == "win32":
        return WindowsHotkeys(bindings, callback)
    if kind == "x11":
        return X11Hotkeys(bindings, callback)
    return NullHotkeys(bindings, callback)
