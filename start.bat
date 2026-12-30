@echo off
cd /d "%~dp0"
set PATH=%ProgramFiles%\nodejs;%PATH%

echo ================================================
echo   Central de Atendimentos JC (WPP Helpdesk)
echo ================================================
echo.
echo Iniciando servidor Node.js (Express + Socket.IO + Baileys
echo + Firebase Authentication + Cloud Firestore)...
echo.
echo Requisito: arquivo .env configurado e Service Account em data\firebase-service-account.json
if not exist "data\firebase-service-account.json" (
  echo [AVISO] data\firebase-service-account.json nao encontrado!
  echo         Configure a chave privada do Firebase ou FIREBASE_SERVICE_ACCOUNT_JSON no .env antes de iniciar.
  echo         Consulte docs\INSTALACAO.md para instrucoes.
  echo.
)

if not exist "node_modules\.package-lock.json" (
  echo Instalando dependencias via npm.cmd install...
  call npm.cmd install
  if errorlevel 1 (
    echo [ERRO] Falha ao instalar dependencias via npm.cmd install.
    pause
    exit /b 1
  )
  echo.
)

if not exist "public\js\firebase-bundle.js" (
  echo Gerando bundle cliente Firebase via npm.cmd run build:client...
  call npm.cmd run build:client
  if errorlevel 1 (
    echo [ERRO] Falha ao gerar bundle cliente Firebase via npm.cmd run build:client.
    pause
    exit /b 1
  )
  echo.
)

echo Servidor disponivel em:
echo   - Local:      http://localhost:3000
echo   - Rede LAN:   http://^<SEU_IP^>:3000  (ex.: http://10.0.0.3:3000)
echo.
echo Credenciais iniciais: configuradas via SEED_ADMIN_EMAIL e SEED_ADMIN_PASSWORD no .env
echo   (altere a senha do administrador apos o primeiro login)
echo.
echo ATENCAO: Use apenas na rede local. Nao abra portas no roteador nem exponha a internet.
echo ================================================
echo.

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
