"""Job queue: one worker, bounded queue, per-owner ownership, expiry, cancel.

Raw audio is spooled to disk only until it has been decoded; it is deleted
right then (and on any failure, cancellation or restart), never kept after
processing. Results live in memory only and expire."""
from __future__ import annotations

import os
import secrets
import threading
import time
from collections import deque
from dataclasses import dataclass, field

from .engine import Cancelled, EngineError

QUEUED, RUNNING, DONE, FAILED, CANCELLED = "queued", "running", "done", "failed", "cancelled"
ACTIVE = (QUEUED, RUNNING)


class QueueFull(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


@dataclass
class Job:
    id: str
    owner: str
    digest: str
    language: str | None
    audio_path: str | None
    created: float
    state: str = QUEUED
    progress: float = 0.0
    result: dict | None = None
    error: dict | None = None
    finished: float | None = None
    cancel: threading.Event = field(default_factory=threading.Event)

    def public(self, with_result=False) -> dict:
        d = {"id": self.id, "state": self.state, "progress": round(self.progress, 3)}
        if self.error:
            d["error"] = self.error
        if with_result and self.result is not None:
            d["result"] = self.result
        return d


def _remove(path: str | None) -> None:
    if path:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


class JobManager:
    def __init__(self, engine, cfg, clock=time.monotonic):
        self.engine, self.cfg, self.clock = engine, cfg, clock
        self.jobs: dict[str, Job] = {}
        self.q: deque[str] = deque()
        self.cv = threading.Condition()
        self.stopping = False
        self.worker = threading.Thread(target=self._run, name="tx-worker", daemon=True)

    def start(self):
        self.worker.start()

    def stop(self):
        with self.cv:
            self.stopping = True
            for j in self.jobs.values():
                j.cancel.set()
            self.cv.notify_all()
        self.worker.join(timeout=10)
        for j in list(self.jobs.values()):
            _remove(j.audio_path)

    # -------------------------------------------------------- admission
    def check_capacity(self, owner: str) -> None:
        """Called before the upload body is read, so a full queue costs nothing."""
        with self.cv:
            self._expire()
            act = [j for j in self.jobs.values() if j.state in ACTIVE]
            if len(act) >= self.cfg.max_queue:
                raise QueueFull("queue_full")
            if sum(1 for j in act if j.owner == owner) >= self.cfg.max_jobs_per_owner:
                raise QueueFull("owner_limit")

    def find_duplicate(self, owner, digest, language):
        for j in self.jobs.values():
            if j.owner == owner and j.digest == digest and j.language == language and j.state in (QUEUED, RUNNING, DONE):
                return j
        return None

    def submit(self, owner, digest, language, audio_path):
        """Returns (job, duplicate). Takes ownership of audio_path."""
        with self.cv:
            self._expire()
            dup = self.find_duplicate(owner, digest, language)
            if dup:
                _remove(audio_path)
                return dup, True
            act = [j for j in self.jobs.values() if j.state in ACTIVE]
            if len(act) >= self.cfg.max_queue or sum(1 for j in act if j.owner == owner) >= self.cfg.max_jobs_per_owner:
                _remove(audio_path)
                raise QueueFull("queue_full")
            job = Job(secrets.token_urlsafe(16), owner, digest, language, audio_path, self.clock())
            self.jobs[job.id] = job
            self.q.append(job.id)
            self.cv.notify()
            return job, False

    # ------------------------------------------------------ access
    def get(self, job_id: str, owner: str) -> Job | None:
        """A job is visible only to the owner that created it."""
        with self.cv:
            self._expire()
            j = self.jobs.get(job_id)
            return j if j and secrets.compare_digest(j.owner, owner) else None

    def cancel(self, job_id: str, owner: str) -> Job | None:
        with self.cv:
            j = self.get(job_id, owner)
            if not j:
                return None
            if j.state == QUEUED:
                j.state = CANCELLED
                j.finished = self.clock()
                _remove(j.audio_path)
                j.audio_path = None
                try:
                    self.q.remove(j.id)
                except ValueError:
                    pass
            elif j.state == RUNNING:
                j.cancel.set()       # the worker finishes the cancellation
            return j

    def delete(self, job_id: str, owner: str) -> bool:
        """Cancel if active, then forget the job and its result."""
        j = self.cancel(job_id, owner)
        if not j:
            return False
        with self.cv:
            if j.state != RUNNING:
                self.jobs.pop(j.id, None)
        return True

    def _expire(self):
        now = self.clock()
        for jid in [k for k, j in self.jobs.items()
                    if j.state in (DONE, FAILED, CANCELLED) and j.finished is not None
                    and now - j.finished > self.cfg.result_ttl_s]:
            self.jobs.pop(jid, None)

    def sweep(self):
        with self.cv:
            self._expire()

    # ------------------------------------------------------ worker
    def _run(self):
        try:
            os.nice(self.cfg.nice)
        except (OSError, AttributeError):
            pass
        while True:
            with self.cv:
                while not self.q and not self.stopping:
                    self.cv.wait(timeout=30)
                    self._expire()
                if self.stopping:
                    return
                job = self.jobs.get(self.q.popleft())
                if not job or job.state != QUEUED:
                    continue
                job.state = RUNNING
            self._process(job)

    def _process(self, job: Job):
        started = self.clock()
        timed_out = lambda: self.clock() - started > self.cfg.job_timeout_s  # noqa: E731
        stop_now = lambda: job.cancel.is_set() or self.stopping or timed_out()  # noqa: E731
        path = job.audio_path
        try:
            audio = self.engine.decode(path, self.cfg.max_audio_seconds)
            _remove(path)          # raw audio is gone before inference starts
            job.audio_path = None
            if stop_now():
                raise Cancelled()
            segs, lang, dur = self.engine.transcribe(audio, job.language, lambda p: setattr(job, "progress", p), stop_now)
            result = {"language": lang, "duration": round(dur, 3), "model": self.engine.model_name,
                      "segments": [{"start": round(s["start"], 3), "end": round(max(s["end"], s["start"]), 3),
                                    "text": " ".join(str(s["text"]).split())} for s in segs if str(s["text"]).strip()]}
            with self.cv:
                if job.cancel.is_set():
                    raise Cancelled()
                job.result, job.progress, job.state = result, 1.0, DONE
        except Cancelled:
            with self.cv:
                job.state = FAILED if timed_out() and not job.cancel.is_set() else CANCELLED
                if job.state == FAILED:
                    job.error = {"code": "timeout", "message": "Transcription took too long and was stopped."}
        except EngineError as e:
            with self.cv:
                job.state, job.error = FAILED, {"code": e.code, "message": str(e)}
        except Exception:  # noqa: BLE001 - never leak internals to the client
            with self.cv:
                job.state, job.error = FAILED, {"code": "engine_failed", "message": "Transcription failed on the server."}
        finally:
            _remove(path)
            job.audio_path = None
            with self.cv:
                job.finished = self.clock()
