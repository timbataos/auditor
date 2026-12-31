@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0"
set "VERSION=0.14.0"
set "BOOTSTRAP=%LOCALAPPDATA%\Auditor\Bootstrap"
if defined AUDITOR_BOOTSTRAP_DIR set "BOOTSTRAP=%AUDITOR_BOOTSTRAP_DIR%"
set "ARCH=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "ARCH=%PROCESSOR_ARCHITEW6432%"
if /i "%ARCH%"=="AMD64" goto x64
if /i "%ARCH%"=="ARM64" goto arm64
echo Unsupported Windows platform. See LOCAL_SETUP.md.
goto fail
:x64
set "PLATFORM=x86_64-pc-windows-msvc"
set "EXPECTED_SHA=4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f"
goto setup
:arm64
set "PLATFORM=aarch64-pc-windows-msvc"
set "EXPECTED_SHA=8499027486706f43a068b484e8ff22cc2eafe84d9207da46de848832544ff404"
:setup
set "UV_PYTHON_INSTALL_DIR=%BOOTSTRAP%\python"
set "UV_PYTHON_BIN_DIR=%BOOTSTRAP%\bin"
set "UV_CACHE_DIR=%BOOTSTRAP%\cache"
set "UV=%BOOTSTRAP%\uv-%VERSION%-%PLATFORM%\uv.exe"
set "AUTO_YES=0"
if "%~1"=="--yes" set "AUTO_YES=1"
if "%~2"=="--yes" set "AUTO_YES=1"
if exist "%UV%" goto python
if "%AUTO_YES%"=="1" goto download
choice /C YN /N /M "Download the free portable Python installer from GitHub (~16 MB)? [Y/N] "
if errorlevel 2 goto cancelled
:download
set "UV_URL=https://github.com/astral-sh/uv/releases/download/%VERSION%/uv-%PLATFORM%.zip"
powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $p=Split-Path -Parent $env:UV; New-Item -ItemType Directory -Force -Path $p | Out-Null; $s=Join-Path $env:BOOTSTRAP ('.download.'+[Guid]::NewGuid().ToString('N')); New-Item -ItemType Directory -Path $s | Out-Null; try { $z=Join-Path $s 'uv.zip'; Invoke-WebRequest -UseBasicParsing -Uri $env:UV_URL -OutFile $z; if((Get-FileHash -Algorithm SHA256 $z).Hash.ToLowerInvariant() -ne $env:EXPECTED_SHA){throw 'Installer checksum mismatch; nothing was executed'}; Expand-Archive -LiteralPath $z -DestinationPath $s; $f=@(Get-ChildItem -LiteralPath $s -Filter uv.exe -File -Recurse); if($f.Count -ne 1){throw 'Unexpected installer archive'}; Copy-Item -LiteralPath $f[0].FullName -Destination $env:UV } finally { Remove-Item -LiteralPath $s -Force -Recurse }"
if errorlevel 1 goto fail
if not exist "%UV%" goto fail
:python
"%UV%" python find --managed-python --no-python-downloads 3.12 >nul 2>nul
if not errorlevel 1 goto launch
if "%AUTO_YES%"=="1" goto installpython
choice /C YN /N /M "Download Python 3.12 into your private Auditor folder (no system installation)? [Y/N] "
if errorlevel 2 goto cancelled
:installpython
"%UV%" python install 3.12
if errorlevel 1 goto fail
:launch
if "%~1"=="--bootstrap-check" goto check
"%UV%" run --no-project --python 3.12 --managed-python --no-python-downloads python start_local.py %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" if "%AUTO_YES%"=="0" pause
exit /b %RESULT%
:check
"%UV%" run --no-project --python 3.12 --managed-python --no-python-downloads python -c "import sys,venv; assert sys.version_info[:2]==(3,12); print('BOOTSTRAP_OK',sys.version.split()[0])"
exit /b %ERRORLEVEL%
:cancelled
echo Setup cancelled. No further downloads started.
exit /b 2
:fail
echo Setup failed. Check your internet connection, then run this launcher again.
if not "%AUTO_YES%"=="1" pause
exit /b 1
