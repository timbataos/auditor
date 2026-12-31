"""Public release boundary checks; no credentials or private origins in public ZIPs."""
from pathlib import Path
import json
import re
import zipfile

root = Path(__file__).resolve().parents[1]
version = json.loads((root / "extension/manifest.json").read_text())["version"]
dist = root / "dist"
extension = dist / f"auditor-chrome-{version}.zip"
store = dist / f"auditor-store-{version}.zip"
companion = dist / f"auditor-transcription-{version}.zip"
for path in (extension, store, companion):
    with zipfile.ZipFile(path) as z:
        assert z.testzip() is None
        assert len(z.namelist()) == len(set(z.namelist()))
        assert not any(n.startswith("/") or ".." in n.split("/") for n in z.namelist())
        assert not any(re.search(r"(^|/)(token|\.env|\.venv|models|spool|test-output)(/|$)", n) for n in z.namelist())
        for n in z.namelist():
            if n.endswith(("manifest.json", ".html")):
                assert not re.search(rb"http://100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d+\.\d+", z.read(n)), n
with zipfile.ZipFile(store) as z:
    assert "manifest.json" in z.namelist()
    assert all(n.endswith((".js", ".json", ".png", ".html", ".css")) and not n.startswith(("transcribe-service/", "auditor-chrome/")) for n in z.namelist())
    m = json.loads(z.read("manifest.json"))
    assert m["content_security_policy"]["extension_pages"] == "script-src 'self'; object-src 'self'; connect-src 'self' blob: data: http://127.0.0.1:*; img-src 'self' data: blob:; media-src 'self' blob:"
    assert set(m["permissions"]) == {"activeTab","scripting","tabCapture","offscreen","storage"}
    assert "host_permissions" not in m
with zipfile.ZipFile(companion) as z:
    for name in ("transcribe-service/start-auditor-transcription.sh", "transcribe-service/Start-Auditor-Transcription.command"):
        assert z.getinfo(name).external_attr >> 16 & 0o111 == 0o111
    assert "transcribe-service/Start-Auditor-Transcription.cmd" in z.namelist()
    assert "LICENSE" in z.namelist()
print("PUBLIC_PACKAGE_BOUNDARY_OK")
