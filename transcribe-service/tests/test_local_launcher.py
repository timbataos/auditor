import json
from pathlib import Path
import pytest
import start_local as launcher
from auditor_transcribe.config import load, read_token


def test_local_config_absolute_and_restricted(tmp_path, monkeypatch):
    cfg = launcher.make_config(tmp_path)
    c = load(str(cfg))
    assert c.host == "127.0.0.1" and c.port == 18830 and c.allow_loopback
    for p in (c.token_file, c.model_dir, c.spool_dir, c.log_file):
        assert Path(p).parent == tmp_path
    monkeypatch.setenv("AUDITOR_TX_HOST", "0.0.0.0")
    assert "AUDITOR_TX_HOST" not in launcher.private_env()


def test_first_prepare_and_repeat_preserve_token(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(launcher, "port_free", lambda: True)
    monkeypatch.setattr(launcher, "prepare", lambda *a: Path("fake-python"))
    assert launcher.main(["prepare", "--data-dir", str(tmp_path)]) == 0
    token = read_token(str(tmp_path / "token"))
    assert token in capsys.readouterr().out
    assert launcher.main(["prepare", "--data-dir", str(tmp_path)]) == 0
    assert token == read_token(str(tmp_path / "token"))
    assert token not in capsys.readouterr().out
    assert launcher.main(["show-token", "--data-dir", str(tmp_path)]) == 0
    assert token == capsys.readouterr().out.strip()
    assert launcher.main(["rotate-token", "--data-dir", str(tmp_path)]) == 0
    assert token != read_token(str(tmp_path / "token"))


def test_busy_port_never_changes_token(tmp_path, monkeypatch):
    monkeypatch.setattr(launcher, "port_free", lambda: False)
    with pytest.raises(launcher.ConfigError):
        launcher.main(["rotate-token", "--data-dir", str(tmp_path)])
    assert not (tmp_path / "token").exists()


def test_cancel_download(tmp_path, monkeypatch):
    monkeypatch.setattr("builtins.input", lambda _: "n")
    with pytest.raises(SystemExit):
        launcher.prepare(tmp_path, False)
    assert not (tmp_path / "runtime").exists()
