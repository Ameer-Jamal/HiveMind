@echo off
rem Windows launcher for the HiveMind manager. Prefers the Python launcher.
setlocal
where py >NUL 2>NUL
if %ERRORLEVEL%==0 (
  py -3 "%~dp0hivemind" %*
) else (
  python "%~dp0hivemind" %*
)
exit /b %ERRORLEVEL%
