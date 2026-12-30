"""Shortcut parsing, click detection, annotations and the no-keylogging rule."""

import re
from pathlib import Path

import pytest

from auditor.annotations import AnnotationLayer, Shape, render_annotated
from auditor.config import DEFAULT_SHORTCUTS, Config
from auditor.platform_caps import capabilities
from auditor.pointer import ClickDetector, LEFT, RIGHT, WIN_MOUSE_VKS
from auditor.shortcuts import ShortcutError, create_backend, parse, to_windows, to_x11

PKG = Path(__file__).resolve().parents[1] / "auditor"


def test_parse_shortcuts():
    c = parse("ctrl + alt + m")
    assert str(c) == "Ctrl+Alt+M"
    assert to_windows(c) == (0x4000 | 2 | 1, ord("M"))
    assert to_x11(c) == (4 | 8, "m")
    assert to_windows(parse("Shift+F9"))[1] == 0x78
    assert to_x11(parse("Ctrl+Space")) == (4, "space")
    for p in DEFAULT_SHORTCUTS.values():
        parse(p)


@pytest.mark.parametrize("bad", ["", "M", "Shift+A", "Ctrl+Alt", "Ctrl+A+B", "Ctrl+é"])
def test_reject_unsafe_or_invalid_shortcuts(bad):
    with pytest.raises(ShortcutError):
        parse(bad)


def test_null_backend_reports_bad_bindings():
    b = create_backend("wayland", {"marker": "Ctrl+Alt+M", "pause_resume": "P"}, lambda a: None)
    assert not b.supported
    assert "pause_resume" in b.errors and "marker" in b.combos


def test_click_detector():
    d = ClickDetector()
    assert d.update(LEFT) == ["left"]
    assert d.update(LEFT) == []            # held, not a new click
    assert d.update(LEFT | RIGHT) == ["right"]
    assert d.update(0) == []
    assert set(WIN_MOUSE_VKS.values()) == {1, 2, 4}  # mouse buttons only


def test_no_keyboard_hooks_in_source():
    """Static guard: no API that can observe arbitrary keystrokes."""
    forbidden = [r"SetWindowsHookEx", r"WH_KEYBOARD", r"GetKeyboardState", r"XRecord", r"pynput",
                 r"keyboard\.on_press", r"XQueryKeymap", r"installEventFilter\(.*Key"]
    for py in PKG.rglob("*.py"):
        src = py.read_text(encoding="utf-8")
        for pat in forbidden:
            assert not re.search(pat, src), f"{pat} found in {py.name}"
        for m in re.finditer(r"GetAsyncKeyState\((\w+)\)", src):
            assert m.group(1) == "vk", f"GetAsyncKeyState must only be called on mouse VKs ({py.name})"


def test_annotation_layer_undo_clear_replay():
    layer = AnnotationLayer()
    assert layer.add("arrow", [(0, 0), (1, 1)]) is None  # too short to be intentional
    a = layer.add("arrow", [(0, 0), (5, 5), (50, 40)])
    assert a.points == [(0, 0), (50, 40)]
    layer.add("pen", [(1, 1), (2, 2), (3, 5)])
    layer.add("circle", [(10, 10), (60, 50)])
    assert len(layer) == 3
    assert layer.undo().kind == "circle"
    assert layer.clear() == 2 and len(layer) == 0
    with pytest.raises(ValueError):
        layer.add("text", [(0, 0)])
    events = [
        {"type": "annotation_add", "t": 1, "shape": Shape("pen", [(0, 0), (1, 1)], id=1).to_dict()},
        {"type": "annotation_add", "t": 2, "shape": Shape("circle", [(0, 0), (9, 9)], id=2).to_dict()},
        {"type": "annotation_undo", "t": 3},
        {"type": "annotation_clear", "t": 5},
    ]
    assert [s.kind for s in AnnotationLayer.replay(events, 2.5).shapes] == ["pen", "circle"]
    assert [s.kind for s in AnnotationLayer.replay(events, 4).shapes] == ["pen"]
    assert AnnotationLayer.replay(events, 9).shapes == []


def test_render_annotated_scales_to_native_pixels(qapp):
    from PySide6.QtGui import QColor, QImage

    img = QImage(400, 300, QImage.Format.Format_RGB32)
    img.fill(QColor("#ffffff"))
    shapes = [Shape("circle", [(20, 20), (100, 80)], width=4), Shape("arrow", [(10, 140), (150, 140)])]
    out = render_annotated(img, shapes, scale=2.0, marker=3)
    assert img.pixelColor(200, 40).name() == "#ffffff"   # original untouched
    assert out.pixelColor(120, 40).name() != "#ffffff"   # top of circle at 2x scale
    assert out.pixelColor(120, 100).name() == "#ffffff"  # circle is not filled
    assert out.pixelColor(150, 280).name() != "#ffffff"  # arrow shaft at y=140*2
    assert out.pixelColor(390, 290).name() == "#ffffff"


def test_capabilities_and_config(tmp_path):
    assert capabilities("wayland")["screen_capture"] is False
    assert capabilities("windows")["exclude_own_windows"] is True
    assert capabilities("x11")["global_hotkeys"] is True
    p = tmp_path / "c.json"
    cfg = Config(sessions_dir=str(tmp_path))
    cfg.shortcuts["marker"] = "Ctrl+Shift+F8"
    cfg.save(p)
    p.write_text(p.read_text().replace('"fps": 10', '"fps": 999'))
    cfg2 = Config.load(p)
    assert cfg2.shortcuts["marker"] == "Ctrl+Shift+F8" and cfg2.shortcuts["undo"] == "Ctrl+Alt+Z"
    assert cfg2.fps == 30
