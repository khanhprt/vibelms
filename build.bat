@echo off
setlocal

cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo [LOI] Khong tim thay npm. Hay cai Node.js 22+ roi chay lai.
  exit /b 1
)

if not exist "node_modules" (
  echo [INFO] Dang cai dependency...
  call npm ci
  if errorlevel 1 goto :failed
)

echo.
echo [1/3] Kiem tra ma nguon...
call npm run lint
if errorlevel 1 goto :failed

echo.
echo [2/3] Chay test...
call npm test
if errorlevel 1 goto :failed

echo.
echo [3/3] Build va dong goi file ZIP de phat hanh...
call npm run zip
if errorlevel 1 goto :failed

echo.
echo HOAN TAT
echo - Thu muc de Load unpacked: .release\chrome-mv3
echo - File ZIP de upload Chrome Web Store: .release\*.zip
echo.
pause
exit /b 0

:failed
echo.
echo BUILD THAT BAI. Xem loi o phia tren.
pause
exit /b 1
