@echo off
setlocal
title RePrompt
cd /d "%~dp0"

REM Two modes:
REM   start-reprompt.bat        everyday use: one window, one port, about a second to start
REM   start-reprompt.bat dev    working on the code: hot reload, web on :4200, API on :5144
REM
REM Keep echo lines free of parentheses, angle brackets, pipes and ampersands. Inside a
REM block a closing parenthesis ends the block early, and anywhere else the others
REM redirect or pipe. That is what broke an earlier version of this file.

if /I "%~1"=="dev" goto dev

where dotnet >NUL 2>&1
if errorlevel 1 (
    echo [ERROR] .NET SDK not found on PATH.
    echo         Install it from https://dotnet.microsoft.com/download
    goto fail
)

REM Skips both builds when nothing has changed since the last one.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\build-if-stale.ps1"
if errorlevel 1 goto fail

REM Free the port if an old instance is still running. The trailing space in ":5144 "
REM anchors the port number so 15144 or 51440 do not match.
for /f "tokens=5" %%p in ('netstat -aon ^| findstr "LISTENING" ^| findstr /C:":5144 "') do taskkill /F /PID %%p >NUL 2>&1

REM Open the browser once the server answers, without holding up this window.
if not defined REPROMPT_NO_BROWSER start "" /B powershell -NoProfile -Command "for ($i = 0; $i -lt 120; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:5144/api/health | Out-Null; Start-Process http://localhost:5144; break } catch { Start-Sleep -Milliseconds 250 } }"

echo.
echo ================================================
echo  RePrompt is running at http://localhost:5144
echo  Close this window to stop it.
echo ================================================
echo.

set ASPNETCORE_ENVIRONMENT=Production
set ASPNETCORE_URLS=http://localhost:5144
cd /d "%~dp0backend\RePrompt.Api"
dotnet "bin\Release\net10.0\RePrompt.Api.dll"

REM Only reached if the server stopped by itself, so keep the reason on screen.
echo.
echo RePrompt stopped.
pause
exit /b 0


:dev
where dotnet >NUL 2>&1
if errorlevel 1 (
    echo [ERROR] .NET SDK not found on PATH.
    goto fail
)
where npm >NUL 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js / npm not found on PATH. Install it from https://nodejs.org/
    goto fail
)
REM npm runs from inside frontend. npm install --prefix reads package.json from the
REM current directory instead, so it fails on a fresh clone.
if not exist "frontend\node_modules" (
    echo [SETUP] Installing frontend dependencies. This can take a few minutes...
    pushd frontend
    call npm install
    if errorlevel 1 (
        popd
        goto fail
    )
    popd
)

for /f "tokens=5" %%p in ('netstat -aon ^| findstr "LISTENING" ^| findstr /C:":4200 "') do taskkill /F /PID %%p >NUL 2>&1
for /f "tokens=5" %%p in ('netstat -aon ^| findstr "LISTENING" ^| findstr /C:":5144 "') do taskkill /F /PID %%p >NUL 2>&1

REM /D sets each window's working directory, which avoids nesting quotes in cmd /k.
start "RePrompt API - dev" /D "%~dp0backend\RePrompt.Api" cmd /k dotnet run
start "RePrompt Web - dev" /D "%~dp0frontend" cmd /k npm start

if not defined REPROMPT_NO_BROWSER start "" /B powershell -NoProfile -Command "for ($i = 0; $i -lt 240; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 http://localhost:4200 | Out-Null; Start-Process http://localhost:4200; break } catch { Start-Sleep -Milliseconds 500 } }"

echo.
echo ================================================
echo  Dev mode: hot reload is on.
echo  Web : http://localhost:4200   window "RePrompt Web - dev"
echo  API : http://localhost:5144   window "RePrompt API - dev"
echo  Close BOTH server windows to stop.
echo ================================================
echo.
pause
exit /b 0


:fail
echo.
echo Startup aborted.
pause
exit /b 1
