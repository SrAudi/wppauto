@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "PATH=%ProgramFiles%\nodejs;%PATH%"

title Central de Atendimentos JC

echo ==================================================
echo   Central de Atendimentos JC — Inicializador
echo ==================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [ERRO] Node.js nao encontrado no sistema.
  echo Instale o Node.js LTS em https://nodejs.org e tente novamente.
  pause
  exit /b 1
)

if not exist "data\firebase-service-account.json" (
  echo [AVISO] Arquivo data\firebase-service-account.json nao encontrado.
  echo         Certifique-se de que a credencial do Firebase esteja configurada.
  echo.
)

if not exist "node_modules\.package-lock.json" (
  echo Instalando dependencias ^(npm install^)...
  call npm.cmd install
  if errorlevel 1 (
    echo [ERRO] Falha ao instalar dependencias.
    pause
    exit /b 1
  )
  echo.
)

if not exist "public\js\firebase-bundle.js" (
  echo Gerando bundle do Firebase...
  call npm.cmd run build:client
  if errorlevel 1 (
    echo [ERRO] Falha ao gerar public\js\firebase-bundle.js.
    pause
    exit /b 1
  )
  echo.
)

powershell -NoProfile -Command "try { $r = Invoke-RestMethod -Uri 'http://localhost:3000/api/health' -TimeoutSec 2; if ($r.ok) { exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
if not errorlevel 1 (
  echo [OK] O servidor ja esta rodando em http://localhost:3000
  echo Abrindo no navegador...
  start "" msedge "http://localhost:3000" 2>nul || start "" "http://localhost:3000"
  timeout /t 2 /nobreak >nul
  exit /b 0
)

echo Iniciando servidor em http://localhost:3000 ...
echo O navegador sera aberto automaticamente assim que o servidor ficar pronto.
echo (Mantenha esta janela aberta enquanto estiver usando o sistema.)
echo.

start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 30; $i++) { try { $r = Invoke-RestMethod -Uri 'http://localhost:3000/api/health' -TimeoutSec 2; if ($r.ok) { Start-Process msedge 'http://localhost:3000' -ErrorAction SilentlyContinue; if (-not $?) { Start-Process 'http://localhost:3000' }; break } } catch {} Start-Sleep -Milliseconds 600 }"

:run_server
set "WPP_SUPERVISED=1"
node src/server.js
set "EXIT_CODE=%ERRORLEVEL%"
if "%EXIT_CODE%"=="75" (
  echo.
  echo [UPDATE] Atualizacao aplicada com sucesso! Reiniciando servidor em 2 segundos...
  timeout /t 2 /nobreak >nul
  goto run_server
)

echo.
if not "%EXIT_CODE%"=="0" (
  echo [ERRO] O servidor foi encerrado com codigo %EXIT_CODE%.
  pause
)
exit /b %EXIT_CODE%
