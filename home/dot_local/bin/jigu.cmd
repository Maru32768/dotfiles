@echo off
setlocal
rem Windows has no shebang: ensure Node 26+ even inside repos pinned to an older Node.
if not exist "%~dp0jigu.mjs" (
  echo jigu: bundle not found at "%~dp0jigu.mjs" ^(run chezmoi apply^)>&2
  exit /b 127
)
set "NODE_MAJOR=0"
for /f %%V in ('node -p "parseInt(process.versions.node,10)" 2^>nul') do set "NODE_MAJOR=%%V"
set /a "NODE_MAJOR=NODE_MAJOR+0" >nul 2>&1
if %NODE_MAJOR% GEQ 26 goto :run_node
mise exec node@26 -- node "%~dp0jigu.mjs" %*
exit /b %ERRORLEVEL%

:run_node
node "%~dp0jigu.mjs" %*
exit /b %ERRORLEVEL%
