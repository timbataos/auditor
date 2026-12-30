"""User settings stored as JSON in the per-user config directory."""

from __future__ import annotations

import os
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path

from .storage import atomic_write_json, read_json

ACTIONS = {
    "toggle_record": "Start / stop recording",
    "pause_resume": "Pause / resume",
    "marker": "Add marker (with screenshots)",
    "draw_toggle": "Drawing on / off",
    "screenshot": "Screenshot only",
    "undo": "Undo last drawing",
    "clear": "Clear drawings",
}

DEFAULT_SHORTCUTS = {
    "toggle_record": "Ctrl+Alt+R",
    "pause_resume": "Ctrl+Alt+P",
    "marker": "Ctrl+Alt+M",
    "draw_toggle": "Ctrl+Alt+D",
    "screenshot": "Ctrl+Alt+S",
    "undo": "Ctrl+Alt+Z",
    "clear": "Ctrl+Alt+X",
}


def config_dir() -> Path:
    if env := os.environ.get("AUDITOR_CONFIG_DIR"):
        return Path(env)
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming")) / "Auditor"
    return Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "auditor"


def data_dir() -> Path:
    if env := os.environ.get("AUDITOR_DATA_DIR"):
        return Path(env)
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Auditor"
    return Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local" / "share")) / "auditor"


def default_sessions_dir() -> Path:
    docs = Path.home() / "Documents"
    return (docs if docs.is_dir() else Path.home()) / "Auditor Sessions"


@dataclass
class Config:
    sessions_dir: str = field(default_factory=lambda: str(default_sessions_dir()))
    models_dir: str = field(default_factory=lambda: str(data_dir() / "models"))
    fps: int = 10
    screen_index: int = 0
    mic_enabled: bool = True
    mic_device: str = ""
    shortcuts: dict = field(default_factory=lambda: dict(DEFAULT_SHORTCUTS))
    whisper_model: str = "small"
    language: str = ""  # "" = auto-detect
    log_cursor: bool = True
    pen_color: str = "#ff2d55"
    pen_width: float = 4.0

    @classmethod
    def load(cls, path: Path | None = None) -> "Config":
        path = path or (config_dir() / "config.json")
        data = read_json(path) or {}
        cfg = cls()
        for k, v in data.items():
            if hasattr(cfg, k):
                setattr(cfg, k, v)
        merged = dict(DEFAULT_SHORTCUTS)
        merged.update({k: v for k, v in (cfg.shortcuts or {}).items() if k in ACTIONS})
        cfg.shortcuts = merged
        cfg.fps = max(1, min(30, int(cfg.fps)))
        return cfg

    def save(self, path: Path | None = None) -> None:
        atomic_write_json(path or (config_dir() / "config.json"), asdict(self))
