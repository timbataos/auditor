"""Settings: shortcuts, screen, microphone, folders."""

from __future__ import annotations

from PySide6.QtWidgets import (QCheckBox, QComboBox, QDialog, QDialogButtonBox, QFileDialog,
                               QFormLayout, QHBoxLayout, QLabel, QLineEdit, QMessageBox,
                               QPushButton, QVBoxLayout, QWidget)
from PySide6.QtGui import QGuiApplication

from ..config import ACTIONS, Config
from ..shortcuts import ShortcutError, parse


def list_microphones() -> list[tuple[str, str]]:
    try:
        from PySide6.QtMultimedia import QMediaDevices

        return [(bytes(d.id()).decode("utf-8", "replace"), d.description()) for d in QMediaDevices.audioInputs()]
    except Exception:
        return []


class SettingsDialog(QDialog):
    def __init__(self, config: Config, caps: dict, parent=None):
        super().__init__(parent)
        self.setWindowTitle("Auditor settings")
        self.config = config
        lay = QVBoxLayout(self)
        form = QFormLayout()
        self.sc_edits = {}
        for action, label in ACTIONS.items():
            e = QLineEdit(config.shortcuts.get(action, ""))
            e.setPlaceholderText("e.g. Ctrl+Alt+M")
            e.setAccessibleName(label)
            form.addRow(label, e)
            self.sc_edits[action] = e
        self.screen_box = QComboBox()
        for i, s in enumerate(QGuiApplication.screens()):
            g = s.geometry()
            self.screen_box.addItem(f"{i + 1}: {s.name()} ({g.width()}×{g.height()})", i)
        self.screen_box.setCurrentIndex(max(0, min(config.screen_index, self.screen_box.count() - 1)))
        form.addRow("Screen to record", self.screen_box)
        self.mic_on = QCheckBox("Record microphone")
        self.mic_on.setChecked(config.mic_enabled)
        form.addRow("", self.mic_on)
        self.mic_box = QComboBox()
        self.mic_box.addItem("System default", "")
        for dev_id, desc in list_microphones():
            self.mic_box.addItem(desc, dev_id)
        self.mic_box.setCurrentIndex(max(0, self.mic_box.findData(config.mic_device)))
        form.addRow("Microphone", self.mic_box)
        self.cursor_on = QCheckBox("Log cursor position (5 times a second)")
        self.cursor_on.setChecked(config.log_cursor)
        form.addRow("", self.cursor_on)
        self.sessions = self._folder_row(config.sessions_dir)
        form.addRow("Sessions folder", self.sessions)
        self.models = self._folder_row(config.models_dir)
        form.addRow("Speech models folder", self.models)
        lay.addLayout(form)
        for note in caps.get("notes", []):
            n = QLabel(note)
            n.setWordWrap(True)
            lay.addWidget(n)
        lay.addWidget(QLabel("Shortcuts need Ctrl, Alt or Win (F-keys may be used alone). "
                             "Only these key combinations are watched; other typing is never seen."))
        bb = QDialogButtonBox(QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel)
        bb.accepted.connect(self._save)
        bb.rejected.connect(self.reject)
        lay.addWidget(bb)

    def _folder_row(self, value: str) -> QWidget:
        w = QWidget()
        row = QHBoxLayout(w)
        row.setContentsMargins(0, 0, 0, 0)
        e = QLineEdit(value)
        b = QPushButton("Choose…")
        b.clicked.connect(lambda: e.setText(QFileDialog.getExistingDirectory(self, "Choose folder", e.text()) or e.text()))
        row.addWidget(e)
        row.addWidget(b)
        w.edit = e
        return w

    def _save(self) -> None:
        shortcuts, seen = {}, {}
        for action, e in self.sc_edits.items():
            text = e.text().strip()
            if not text:
                shortcuts[action] = ""
                continue
            try:
                combo = str(parse(text))
            except ShortcutError as exc:
                QMessageBox.warning(self, "Auditor", f"{ACTIONS[action]}: {exc}")
                return
            if combo in seen:
                QMessageBox.warning(self, "Auditor", f"{combo} is used twice.")
                return
            seen[combo] = action
            shortcuts[action] = combo
        c = self.config
        c.shortcuts = shortcuts
        c.screen_index = self.screen_box.currentData()
        c.mic_enabled = self.mic_on.isChecked()
        c.mic_device = self.mic_box.currentData()
        c.log_cursor = self.cursor_on.isChecked()
        c.sessions_dir = self.sessions.edit.text().strip() or c.sessions_dir
        c.models_dir = self.models.edit.text().strip() or c.models_dir
        c.save()
        self.accept()
