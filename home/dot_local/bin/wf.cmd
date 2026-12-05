@echo off
rem Windows has no shebang: run wf.ts natively on Node 26+.
node "%~dp0wf.ts" %*
exit /b %ERRORLEVEL%
