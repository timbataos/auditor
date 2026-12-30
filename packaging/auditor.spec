# PyInstaller spec for a Windows build of Auditor (UNTESTED: not built in V1).
# Build on Windows from the project root:
#     pyinstaller packaging/auditor.spec --noconfirm
# Result: dist/Auditor/Auditor.exe (one-folder build; starts faster than one-file).

from PyInstaller.utils.hooks import collect_data_files

block_cipher = None

a = Analysis(
    ["../auditor/__main__.py"],
    pathex=[".."],
    binaries=[],
    datas=collect_data_files("imageio_ffmpeg"),   # includes binaries/ffmpeg-*.exe
    hiddenimports=["PySide6.QtMultimedia"],
    excludes=["tkinter", "PIL", "pytest", "faster_whisper"],  # whisper: optional, see docs
    noarchive=False,
)
pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)
exe = EXE(
    pyz, a.scripts, [],
    exclude_binaries=True,
    name="Auditor",
    console=False,          # GUI app; use `python -m auditor ...` for CLI commands
    upx=False,
)
coll = COLLECT(exe, a.binaries, a.zipfiles, a.datas, strip=False, upx=False, name="Auditor")
