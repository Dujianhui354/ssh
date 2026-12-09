@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo [1/2] stopping old instance on port 7788 ...
netstat -ano | findstr ":7788" | findstr "LISTENING" >nul
if errorlevel 1 (
  echo     nothing to stop
) else (
  for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":7788" ^| findstr "LISTENING"') do (
    echo     kill PID %%p
    taskkill /PID %%p /F >nul 2>&1
  )
)
timeout /t 1 >nul

echo [2/2] starting server ...
echo     http://127.0.0.1:7788
echo.
call npm start
