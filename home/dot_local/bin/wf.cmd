@echo off
setlocal
rem Windows has no shebang: ensure Node 26+ even inside repos pinned to an older Node.
set "NODE_MAJOR=0"
for /f %%V in ('node -p "parseInt(process.versions.node,10)" 2^>nul') do set "NODE_MAJOR=%%V"
if %NODE_MAJOR% GEQ 26 (
  node "%~dp0wf.mjs" %*
  exit /b %ERRORLEVEL%
)
mise exec node@26 -- node "%~dp0wf.mjs" %*
exit /b %ERRORLEVEL%
