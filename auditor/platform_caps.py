"""Detect the desktop platform and what Auditor can do on it."""

from __future__ import annotations

import os
import sys


def session_type() -> str:
    if sys.platform == "win32":
        return "windows"
    if sys.platform == "darwin":
        return "macos"
    if os.environ.get("WAYLAND_DISPLAY") or os.environ.get("XDG_SESSION_TYPE", "").lower() == "wayland":
        return "wayland"
    if os.environ.get("DISPLAY"):
        return "x11"
    return "headless"


def capabilities(kind: str | None = None) -> dict:
    kind = kind or session_type()
    caps = {
        "platform": kind,
        "screen_capture": kind in ("windows", "x11"),
        "global_hotkeys": kind in ("windows", "x11"),
        "global_clicks": kind in ("windows", "x11"),
        # Windows 10 2004+ can keep our toolbar/overlay out of captures.
        "exclude_own_windows": kind == "windows",
        "notes": [],
    }
    if kind == "wayland":
        caps["notes"].append(
            "Wayland blocks screen capture, global shortcuts and global click tracking for normal apps. "
            "Log in with an X11 session (e.g. 'Ubuntu on Xorg') to record.")
    if kind == "x11":
        caps["notes"].append(
            "On X11 the toolbar and drawings appear in the recording. Transparent drawing needs a "
            "compositing window manager.")
    if kind == "macos":
        caps["notes"].append("macOS is not supported in V1.")
    if kind == "headless":
        caps["notes"].append("No display found.")
    return caps
