@echo off
title GPT Bridge - servidor local
cd /d "%~dp0"
node server.js
echo.
echo O servidor parou. Pressione qualquer tecla para fechar.
pause >nul
