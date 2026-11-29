# GPT Bridge para VS Code

Extensao local do GPT Bridge para integrar o workspace do VS Code ao conector do navegador.

## Recursos da versao 0.4.0

- Novo na 0.4: `symbols`, `workspaceSymbols`, `definition`, `references`, `hover` (language server), `rename`, `applyEdits` (varios arquivos, uma transacao desfazivel), `selection` e `openFile`. `line`/`character` sao 1-based.

- Chat lateral proprio na Activity Bar do VS Code.
- Abas de Chat, Workspace e Extensoes.
- Envio de contexto opcional do arquivo ativo e da selecao atual.
- Transporte de respostas grandes por arquivos em `.runtime/responses`.
- Long polling para reduzir latencia e chamadas desnecessarias.
- Participante nativo `@gptbridge` mantido para compatibilidade.
- Consulta de workspace, documentos, diagnosticos, tarefas e extensoes instaladas.
- Execucao de comandos seguros do VS Code.
- Modo `gptBridge.commandAccess = full` para permitir comandos registrados por outras extensoes pelo ID.

## Configuracao

A extensao usa por padrao o servidor local em `http://127.0.0.1:4577`.

Configure o token pelo comando:

`GPT Bridge: Configurar token`

O provedor do navegador pode ser escolhido pelo comando:

`GPT Bridge: Escolher provedor do navegador`

## Desenvolvimento

Abra esta pasta no VS Code e pressione `F5` para iniciar um Extension Development Host com a versao atual do codigo.

Para gerar o VSIX:

`npx -y @vscode/vsce package --allow-missing-repository -o gpt-bridge-vscode-0.3.0.vsix`

Depois instale o arquivo pelo comando `Extensions: Install from VSIX...` e recarregue a janela do VS Code.

## Seguranca

O acesso arbitrario a comandos registrados por extensoes fica desativado por padrao. Use `gptBridge.commandAccess = full` apenas quando quiser liberar explicitamente esse nivel de integracao.
