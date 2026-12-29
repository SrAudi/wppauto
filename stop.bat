@echo off
echo Parando o WPP Helpdesk...
taskkill //F //IM node.exe 2>nul
if %errorlevel% equ 0 (
  echo Servidor parado.
) else (
  echo Nenhum processo node encontrado em execucao.
)
pause
