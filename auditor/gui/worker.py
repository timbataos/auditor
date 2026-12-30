"""Run slow work (finalize, transcribe, export) off the GUI thread."""

from __future__ import annotations

import threading
import traceback

from PySide6.QtCore import QObject, Signal


class Worker(QObject):
    progress = Signal(str)
    done = Signal(object)
    failed = Signal(str)

    def __init__(self, fn, *args, **kwargs):
        super().__init__()
        self._fn, self._args, self._kwargs = fn, args, kwargs
        self.thread: threading.Thread | None = None

    def start(self) -> "Worker":
        self.thread = threading.Thread(target=self._run, daemon=True, name="auditor-worker")
        self.thread.start()
        return self

    def _run(self) -> None:
        try:
            result = self._fn(*self._args, progress=self.progress.emit, **self._kwargs)
        except Exception as exc:  # report, never crash the GUI
            self.failed.emit(f"{exc}\n\n{traceback.format_exc(limit=3)}")
        else:
            self.done.emit(result)
