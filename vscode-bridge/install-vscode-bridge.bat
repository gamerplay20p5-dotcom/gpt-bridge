@echo off
setlocal
cd /d "%~dp0"

echo.
echo ========================================
echo   GPT Bridge VS Code - instalar 0.3.2
echo ========================================
echo.

where node >nul 2>nul || (
  echo [ERRO] Node.js nao foi encontrado no PATH.
  pause
  exit /b 1
)

where npx >nul 2>nul || (
  echo [ERRO] npx nao foi encontrado no PATH.
  pause
  exit /b 1
)

echo [1/3] Validando extension.js...
node --check extension.js || (
  echo [ERRO] extension.js possui erro de sintaxe.
  pause
  exit /b 1
)

echo [2/3] Gerando gpt-bridge-vscode-0.3.2.vsix...
call npx -y @vscode/vsce package --allow-missing-repository -o gpt-bridge-vscode-0.3.2.vsix || (
  echo [ERRO] Nao foi possivel gerar o VSIX.
  pause
  exit /b 1
)

where code >nul 2>nul || (
  echo.
  echo [AVISO] O comando "code" nao esta no PATH.
  echo O VSIX foi gerado com sucesso em:
  echo   %CD%\gpt-bridge-vscode-0.3.2.vsix
  echo.
  echo Instale manualmente pelo comando "Extensions: Install from VSIX...".
  pause
  exit /b 0
)

echo [3/3] Instalando a extensao no VS Code...
code --install-extension "%CD%\gpt-bridge-vscode-0.3.2.vsix" --force || (
  echo [ERRO] O VSIX foi criado, mas a instalacao automatica falhou.
  echo Instale manualmente pelo comando "Extensions: Install from VSIX...".
  pause
  exit /b 1
)

echo.
echo [OK] GPT Bridge 0.3.2 instalado.
echo Agora execute "Developer: Reload Window" no VS Code.
echo Reinicie tambem o iniciar.bat do GPT Bridge e recarregue a extensao do navegador.
echo.
pause
endlocal
