@echo off
setlocal
cd /d "%~dp0"
if exist "%LOCALAPPDATA%\Python\bin\python.exe" (
  "%LOCALAPPDATA%\Python\bin\python.exe" -X utf8 "%~dp0server.py" --open %*
) else (
  python -X utf8 "%~dp0server.py" --open %*
)
if errorlevel 1 pause
exit /b %ERRORLEVEL%
