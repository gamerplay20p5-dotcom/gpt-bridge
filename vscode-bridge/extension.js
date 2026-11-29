'use strict';

const fs = require('fs');
const vscode = require('vscode');

const fsp = fs.promises;

let pollTimer;
let polling = false;
let pollStopped = false;
let secretToken = '';

function settings() {
  const config = vscode.workspace.getConfiguration('gptBridge');
  return {
    serverUrl: String(config.get('serverUrl') || 'http://127.0.0.1:4577').replace(/\/+$/, ''),
    token: secretToken || String(config.get('token') || ''),
    interval: Math.max(200, Math.min(Number(config.get('pollIntervalMs')) || 500, 10000)),
    provider: String(config.get('chatProvider') || 'auto'),
  };
}

async function loadToken(context) {
  secretToken = String(await context.secrets.get('gptBridge.token') || '');
  const configured = String(vscode.workspace.getConfiguration('gptBridge').get('token') || '');
  if (configured && configured !== secretToken) {
    secretToken = configured;
    await context.secrets.store('gptBridge.token', configured);
    await vscode.workspace.getConfiguration('gptBridge').update('token', '', vscode.ConfigurationTarget.Global);
  }
}

async function rpc(payload) {
  const { serverUrl, token } = settings();
  if (!token) throw new Error('configure gptBridge.token nas configuracoes do VS Code');

  const response = await fetch(serverUrl + '/rpc', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-token': token,
    },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error(body.error || 'erro RPC');
  return body.result;
}

function uriFrom(value) {
  if (value) return vscode.Uri.parse(String(value));
  return vscode.window.activeTextEditor?.document.uri || null;
}

function rangeFrom(value) {
  const start = value && value.start ? value.start : { line: 0, character: 0 };
  const end = value && value.end ? value.end : start;
  return new vscode.Range(
    Number(start.line) || 0,
    Number(start.character) || 0,
    Number(end.line) || 0,
    Number(end.character) || 0,
  );
}

function diagnosticsFor(uri) {
  const entries = vscode.languages.getDiagnostics(uri || undefined);
  return entries.map(([itemUri, diagnostics]) => ({
    uri: itemUri.toString(),
    items: diagnostics.map((item) => ({
      message: item.message,
      severity: item.severity,
      source: item.source || null,
      code: item.code || null,
      range: {
        start: { line: item.range.start.line, character: item.range.start.character },
        end: { line: item.range.end.line, character: item.range.end.character },
      },
    })),
  }));
}

async function executeTask(args) {
  const name = String(args && args.name || '');
  if (!name) throw new Error('informe args.name para runTask');
  const tasks = await vscode.tasks.fetchTasks();
  const candidates = tasks.filter((task) => task.name === name && (!args.source || task.source === args.source));
  if (!candidates.length) throw new Error('tarefa nao encontrada: ' + name);
  const execution = await vscode.tasks.executeTask(candidates[0]);
  return { name: candidates[0].name, source: candidates[0].source, executionId: String(execution.task.executionId || '') };
}

const COMMANDS = new Map([
  ['format', 'editor.action.formatDocument'],
  ['organizeImports', 'editor.action.organizeImports'],
  ['saveAll', 'workbench.action.files.saveAll'],
  ['trimWhitespace', 'editor.action.trimTrailingWhitespace'],
]);

async function executeCommand(args) {
  const key = String(args && args.name || '');
  const direct = String(args && args.id || '');
  const access = String(vscode.workspace.getConfiguration('gptBridge').get('commandAccess') || 'safe');
  let command = COMMANDS.get(key) || '';
  if (!command && direct) {
    if (access !== 'full') throw new Error('comando direto exige gptBridge.commandAccess = full');
    command = direct;
  }
  if (!command) throw new Error('comando VS Code nao permitido: ' + key);
  const commandArgs = Array.isArray(args && args.arguments) ? args.arguments : [];
  const result = await vscode.commands.executeCommand(command, ...commandArgs);
  return { name: key || null, command, executed: true, result: result == null ? null : result };
}

async function listExtensions() {
  return {
    extensions: vscode.extensions.all.map((extension) => ({
      id: extension.id,
      active: extension.isActive,
      extensionPath: extension.extensionPath,
      displayName: extension.packageJSON && (extension.packageJSON.displayName || extension.packageJSON.name) || extension.id,
      version: extension.packageJSON && extension.packageJSON.version || null,
      publisher: extension.packageJSON && extension.packageJSON.publisher || null,
    })),
  };
}

async function listCommands(args = {}) {
  const access = String(vscode.workspace.getConfiguration('gptBridge').get('commandAccess') || 'safe');
  const includeInternal = args.includeInternal === true && access === 'full';
  const filter = String(args.filter || '').trim().toLowerCase();
  const limit = Math.max(1, Math.min(Number(args.limit) || 500, 5000));
  const commands = await vscode.commands.getCommands(includeInternal);
  return {
    commands: commands.filter((command) => !filter || command.toLowerCase().includes(filter)).slice(0, limit),
  };
}

// --- leitura profunda via language server (simbolos, definicoes, referencias) ---

/** Aceita args.uri (string de URI) ou args.path (caminho do disco). */
function uriFromArgs(args) {
  if (args && args.uri) return vscode.Uri.parse(String(args.uri));
  if (args && args.path) return vscode.Uri.file(String(args.path));
  const active = vscode.window.activeTextEditor;
  if (active) return active.document.uri;
  throw new Error('informe args.path (ou abra um arquivo no editor)');
}

/** line/character chegam 1-based (como o editor mostra); o VS Code usa 0-based. */
function positionFromArgs(args) {
  const line = Math.max(1, Number(args && args.line) || 1) - 1;
  const character = Math.max(1, Number(args && args.character) || 1) - 1;
  return new vscode.Position(line, character);
}

function rangeOut(range) {
  return {
    start: { line: range.start.line + 1, character: range.start.character + 1 },
    end: { line: range.end.line + 1, character: range.end.character + 1 },
  };
}

function locationOut(loc) {
  const uri = loc.uri || loc.targetUri;
  const range = loc.range || loc.targetSelectionRange || loc.targetRange;
  return { path: uri.fsPath, uri: uri.toString(), range: rangeOut(range) };
}

function flattenSymbols(list, out = [], depth = 0) {
  for (const s of list || []) {
    out.push({
      name: s.name,
      kind: vscode.SymbolKind[s.kind] || String(s.kind),
      detail: s.detail || undefined,
      depth,
      range: rangeOut(s.range || s.location.range),
    });
    if (s.children && s.children.length) flattenSymbols(s.children, out, depth + 1);
  }
  return out;
}

async function lineSnippet(uri, line, radius = 0) {
  try {
    const document = await vscode.workspace.openTextDocument(uri);
    const from = Math.max(0, line - 1 - radius);
    const to = Math.min(document.lineCount - 1, line - 1 + radius);
    const out = [];
    for (let i = from; i <= to; i++) out.push(document.lineAt(i).text.slice(0, 300));
    return out.join('\n');
  } catch {
    return null;
  }
}

async function deepAction(action, args) {
  switch (action) {
    case 'symbols': {
      const uri = uriFromArgs(args);
      const result = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri);
      return { path: uri.fsPath, symbols: flattenSymbols(result) };
    }
    case 'workspaceSymbols': {
      const query = String(args.query || '');
      const result = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', query);
      const limit = Math.max(1, Math.min(Number(args.limit) || 100, 500));
      return {
        query,
        symbols: (result || []).slice(0, limit).map((s) => ({
          name: s.name,
          kind: vscode.SymbolKind[s.kind] || String(s.kind),
          container: s.containerName || undefined,
          ...locationOut(s.location),
        })),
      };
    }
    case 'definition':
    case 'references': {
      const uri = uriFromArgs(args);
      const command = action === 'definition' ? 'vscode.executeDefinitionProvider' : 'vscode.executeReferenceProvider';
      const result = await vscode.commands.executeCommand(command, uri, positionFromArgs(args));
      const limit = Math.max(1, Math.min(Number(args.limit) || 100, 500));
      const items = [];
      for (const loc of (result || []).slice(0, limit)) {
        const out = locationOut(loc);
        out.snippet = await lineSnippet(vscode.Uri.parse(out.uri), out.range.start.line, Math.min(Number(args.context) || 0, 5));
        items.push(out);
      }
      return { count: items.length, locations: items };
    }
    case 'hover': {
      const uri = uriFromArgs(args);
      const result = await vscode.commands.executeCommand('vscode.executeHoverProvider', uri, positionFromArgs(args));
      const text = (result || []).flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : c.value))).join('\n\n');
      return { path: uri.fsPath, hover: text.slice(0, 8000) };
    }
    case 'rename': {
      const uri = uriFromArgs(args);
      const newName = String(args.newName || '').trim();
      if (!newName) throw new Error('rename exige args.newName');
      const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', uri, positionFromArgs(args), newName);
      if (!edit) throw new Error('o language server nao conseguiu renomear nessa posicao');
      const entries = edit.entries().map(([u, edits]) => ({ path: u.fsPath, edits: edits.length }));
      if (args.dryRun === true) return { dryRun: true, files: entries.length, entries };
      const applied = await vscode.workspace.applyEdit(edit);
      if (applied && args.save !== false) await vscode.workspace.saveAll(false);
      return { applied, files: entries.length, entries };
    }
    case 'selection': {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return { active: false };
      const s = editor.selection;
      return {
        active: true,
        path: editor.document.fileName,
        languageId: editor.document.languageId,
        range: rangeOut(s),
        text: s.isEmpty ? '' : editor.document.getText(s).slice(0, 50000),
        visibleRanges: editor.visibleRanges.map(rangeOut),
      };
    }
    case 'applyEdits': {
      // Varias edicoes em varios arquivos como UMA transacao desfazivel (Ctrl+Z).
      const files = Array.isArray(args.files) ? args.files : [];
      if (!files.length) throw new Error('applyEdits exige args.files: [{path, edits:[{range,text}]}]');
      const edit = new vscode.WorkspaceEdit();
      let count = 0;
      for (const f of files) {
        const uri = vscode.Uri.file(String(f.path));
        for (const e of f.edits || []) {
          const r = e.range || {};
          const range = new vscode.Range(
            Math.max(0, (Number(r.start && r.start.line) || 1) - 1),
            Math.max(0, (Number(r.start && r.start.character) || 1) - 1),
            Math.max(0, (Number(r.end && r.end.line) || 1) - 1),
            Math.max(0, (Number(r.end && r.end.character) || 1) - 1),
          );
          edit.replace(uri, range, String(e.text == null ? '' : e.text));
          count++;
        }
      }
      if (args.dryRun === true) return { dryRun: true, files: files.length, edits: count };
      const applied = await vscode.workspace.applyEdit(edit);
      return { applied, files: files.length, edits: count };
    }
    case 'openFile': {
      const uri = uriFromArgs(args);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      if (args.line) {
        const pos = positionFromArgs(args);
        editor.selection = new vscode.Selection(pos, pos);
        editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
      return { opened: document.fileName };
    }
    default:
      return undefined;
  }
}

async function executeAction(action, args = {}) {
  const deep = await deepAction(action, args || {});
  if (deep !== undefined) return deep;
  switch (action) {
    case 'workspace':
      return {
        folders: (vscode.workspace.workspaceFolders || []).map((folder) => ({
          name: folder.name,
          uri: folder.uri.toString(),
          path: folder.uri.fsPath,
        })),
      };
    case 'document': {
      const uri = uriFrom(args.uri);
      if (!uri) throw new Error('nenhum documento ativo');
      const document = await vscode.workspace.openTextDocument(uri);
      return {
        uri: document.uri.toString(),
        path: document.uri.fsPath,
        languageId: document.languageId,
        version: document.version,
        content: document.getText(),
      };
    }
    case 'diagnostics':
      return { diagnostics: diagnosticsFor(uriFrom(args.uri)) };
    case 'tasks':
      return {
        tasks: (await vscode.tasks.fetchTasks()).map((task) => ({
          name: task.name,
          source: task.source,
          type: task.definition && task.definition.type,
          group: task.group && String(task.group),
        })),
      };
    case 'runTask':
      return executeTask(args);
    case 'extensions':
      return listExtensions();
    case 'commands':
      return listCommands(args);
    case 'command':
      return executeCommand(args);
    case 'edit': {
      const uri = uriFrom(args.uri);
      if (!uri || typeof args.text !== 'string') throw new Error('edit exige uri e text');
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, rangeFrom(args.range), args.text);
      const applied = await vscode.workspace.applyEdit(edit);
      return { applied, uri: uri.toString() };
    }
    default:
      throw new Error('acao VS Code desconhecida: ' + action);
  }
}

async function pollOnce() {
  if (polling || pollStopped) return true;
  polling = true;
  try {
    const response = await rpc({ op: 'vscodePoll', waitMs: 25000 });
    if (!response || !response.task) return true;
    const task = response.task;
    try {
      const result = await executeAction(task.action, task.args || {});
      await rpc({ op: 'vscodeResult', id: task.id, ok: true, result });
    } catch (error) {
      await rpc({ op: 'vscodeResult', id: task.id, ok: false, error: error.message });
    }
  } catch (error) {
    // A extensao pode iniciar antes do servidor ou estar sem token; tenta de novo
    // no proximo ciclo sem interromper o VS Code.
  } finally {
    polling = false;
  }
}

function activeEditorContext() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return { file: null, prompt: '' };

  const document = editor.document;
  const selection = editor.selection;
  const selected = selection && !selection.isEmpty ? document.getText(selection).slice(0, 12000) : '';
  const file = {
    name: document.fileName.split(/[\\/]/).pop(),
    path: document.fileName,
    uri: document.uri.toString(),
    languageId: document.languageId,
    version: document.version,
    selection: selected ? {
      start: { line: selection.start.line, character: selection.start.character },
      end: { line: selection.end.line, character: selection.end.character },
      text: selected,
    } : null,
  };

  let prompt = '[Contexto VS Code]\nArquivo ativo: ' + document.fileName + '\nLinguagem: ' + document.languageId;
  if (selected) prompt += '\nSelecao atual:\n```' + document.languageId + '\n' + selected + '\n```';
  prompt += '\n[/Contexto VS Code]\n\n';
  return { file, prompt };
}

class BridgeChatViewProvider {
  constructor(context) {
    this.context = context;
    this.view = null;
  }

  async refreshContext() {
    if (!this.view) return;
    const current = activeEditorContext();
    await this.view.webview.postMessage({ type: 'context', file: current.file });
  }

  resolveWebviewView(webviewView) {
    this.view = webviewView;
    const webview = webviewView.webview;
    const assetRoot = vscode.Uri.file(__dirname);
    webview.options = {
      enableScripts: true,
      localResourceRoots: [assetRoot],
    };

    const cssUri = webview.asWebviewUri(vscode.Uri.joinPath(assetRoot, 'chat.css'));
    const jsUri = webview.asWebviewUri(vscode.Uri.joinPath(assetRoot, 'chat.js'));
    const nonce = String(Date.now()) + Math.random().toString(36).slice(2);
    webview.html = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${cssUri}">
<title>GPT Bridge</title>
</head>
<body>
<div class="app">
  <header class="top">
    <div class="brand"><div class="brand-icon">GB</div><span class="brand-title">GPT Bridge</span></div>
    <div class="status"><span id="statusDot" class="dot"></span><span id="statusText">Conectando...</span></div>
  </header>
  <nav class="tabs">
    <button class="tab active" data-tab="chat">Chat</button>
    <button class="tab" data-tab="workspace">Workspace</button>
    <button class="tab" data-tab="extensions">Extensoes</button>
  </nav>
  <main id="messages" class="messages"></main>
  <footer class="composer-wrap">
    <div class="context-row">
      <button id="contextChip" class="chip active" title="Incluir contexto do editor"><span>Contexto VS Code</span></button>
      <button id="fileChip" class="chip" title="Usar arquivo ativo"><span>Arquivo ativo</span></button>
    </div>
    <div class="composer">
      <textarea id="prompt" rows="3" placeholder="Pergunte, peça alteracoes ou investigue seu projeto..."></textarea>
      <div class="toolbar">
        <select id="provider" class="tool" title="Provedor">
          <option value="auto">Automatico</option>
          <option value="openai">API OpenAI (sem navegador)</option>
          <option value="chatgpt">ChatGPT</option>
          <option value="gemini">Gemini</option>
          <option value="deepseek">DeepSeek</option>
        </select>
        <button class="tool" id="clear" title="Limpar conversa">Limpar</button>
        <span class="spacer"></span>
        <button id="send" class="send" title="Enviar">↑</button>
      </div>
    </div>
  </footer>
</div>
<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;

    webview.onDidReceiveMessage(async (message) => {
      try {
        if (message.type === 'ready' || message.type === 'refresh-context') {
          await this.refreshContext();
          try {
            await rpc({ op: 'roots' });
            await webview.postMessage({ type: 'status', ok: true, text: 'Conectado' });
          } catch (error) {
            await webview.postMessage({ type: 'status', ok: false, text: 'Offline' });
          }
          return;
        }

        if (message.type === 'reset-conversation') {
          await this.context.workspaceState.update('gptBridge.apiConversationId', undefined);
          return;
        }

        if (message.type === 'provider') {
          const allowed = new Set(['auto', 'openai', 'chatgpt', 'gemini', 'deepseek']);
          if (allowed.has(message.provider)) {
            await vscode.workspace.getConfiguration('gptBridge').update('chatProvider', message.provider, vscode.ConfigurationTarget.Global);
          }
          return;
        }

        if (message.type === 'tab') {
          if (message.tab === 'workspace') {
            const workspace = await executeAction('workspace');
            await webview.postMessage({ type: 'response', text: 'Workspace VS Code:\n```json\n' + JSON.stringify(workspace, null, 2) + '\n```' });
          } else if (message.tab === 'extensions') {
            const extensions = await listExtensions();
            const resumo = extensions.extensions.map((item) => `${item.active ? '●' : '○'} ${item.id} ${item.version || ''}`).join('\n');
            await webview.postMessage({ type: 'response', text: 'Extensoes instaladas:\n```text\n' + resumo + '\n```' });
          }
          return;
        }

        if (message.type === 'send') {
          if (!secretToken) throw new Error('Configure o token com GPT Bridge: Configurar token.');
          const current = activeEditorContext();
          const provider = ['auto', 'openai', 'chatgpt', 'gemini', 'deepseek'].includes(message.provider)
            ? message.provider
            : settings().provider;
          const prompt = (message.useContext ? current.prompt : '') + String(message.text || '').trim();
          if (!prompt.trim()) throw new Error('Mensagem vazia.');

          const payload = { op: 'chatSend', message: prompt, provider, transport: 'file' };
          if (provider === 'openai') {
            payload.conversationId = this.context.workspaceState.get('gptBridge.apiConversationId') || undefined;
          }
          const result = await rpc(payload);
          if (provider === 'openai' && result && result.conversationId) {
            await this.context.workspaceState.update('gptBridge.apiConversationId', result.conversationId);
          }
          let text;
          if (result && result.file) text = await fsp.readFile(result.file, 'utf8');
          else text = typeof result === 'string' ? result : result?.text || JSON.stringify(result, null, 2);
          await webview.postMessage({ type: 'response', text });
        }
      } catch (error) {
        await webview.postMessage({ type: 'error', text: error && error.message ? error.message : String(error) });
      }
    });

    const activeEditorListener = vscode.window.onDidChangeActiveTextEditor(() => this.refreshContext());
    webviewView.onDidDispose(() => activeEditorListener.dispose());
  }
}

function registerChatParticipant(context) {
  if (!vscode.chat || typeof vscode.chat.createChatParticipant !== 'function') return;
  const participant = vscode.chat.createChatParticipant('gptBridge.chatParticipant', async (request, _chatContext, response, token) => {
    if (!secretToken) {
      response.markdown('Configure o token com **GPT Bridge: Configurar token** e tente novamente.');
      return;
    }
    response.progress('Enviando para o ChatGPT do navegador...');
    try {
      const current = settings();
      const access = await rpc({ op: 'roots' });
      response.markdown('**GPT Bridge** · acesso `' + (access.access?.mode || 'scoped') + '` · provedor `' + current.provider + '`\n\n');
      const result = await rpc({ op: 'chatSend', message: String(request.prompt || ''), provider: current.provider, transport: 'file' });
      if (token.isCancellationRequested) return;
      let text;
      if (result && result.file) {
        text = await fsp.readFile(result.file, 'utf8');
      } else {
        text = typeof result === 'string' ? result : result?.text || JSON.stringify(result, null, 2);
      }
      response.markdown(text);
    } catch (error) {
      response.markdown('**GPT Bridge:** ' + error.message);
    }
  });
  participant.iconPath = new vscode.ThemeIcon('comment-discussion');
  context.subscriptions.push(participant);
}

async function activate(context) {
  await loadToken(context);
  const test = vscode.commands.registerCommand('gptBridge.testConnection', async () => {
    try {
      await rpc({ op: 'roots' });
      vscode.window.showInformationMessage('GPT Bridge conectado.');
    } catch (error) {
      vscode.window.showErrorMessage('GPT Bridge: ' + error.message);
    }
  });
  context.subscriptions.push(test);
  registerChatParticipant(context);
  const bridgeChatView = new BridgeChatViewProvider(context);
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('gptBridge.chatView', bridgeChatView, {
    webviewOptions: { retainContextWhenHidden: true },
  }));
  context.subscriptions.push(vscode.commands.registerCommand('gptBridge.openChat', async () => {
    await vscode.commands.executeCommand('gptBridge.chatView.focus');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('gptBridge.configureToken', async () => {
    const token = await vscode.window.showInputBox({ prompt: 'Token do GPT Bridge', password: true, ignoreFocusOut: true });
    if (token == null) return;
    secretToken = token.trim();
    await context.secrets.store('gptBridge.token', secretToken);
    await vscode.workspace.getConfiguration('gptBridge').update('token', '', vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage('Token do GPT Bridge atualizado.');
  }));
  context.subscriptions.push(vscode.commands.registerCommand('gptBridge.configureProvider', async () => {
    const selected = await vscode.window.showQuickPick([
      { label: 'Automatico', value: 'auto', description: 'Usa a aba Builder ou ChatGPT disponivel' },
      { label: 'API OpenAI', value: 'openai', description: 'Direto pela API, sem aba do navegador (cobra por token)' },
      { label: 'ChatGPT', value: 'chatgpt' },
      { label: 'Gemini', value: 'gemini' },
      { label: 'DeepSeek', value: 'deepseek' },
    ], { placeHolder: 'Escolha o provedor/aba do navegador' });
    if (!selected) return;
    await vscode.workspace.getConfiguration('gptBridge').update('chatProvider', selected.value, vscode.ConfigurationTarget.Global);
    vscode.window.showInformationMessage('Provedor do GPT Bridge: ' + selected.label + '.');
  }));

  const startPolling = () => {
    pollStopped = false;
    clearInterval(pollTimer);
    pollTimer = setInterval(pollOnce, settings().interval);
    pollOnce();
  };
  context.subscriptions.push({ dispose: () => {
    pollStopped = true;
    clearInterval(pollTimer);
  } });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(async (event) => {
    if (event.affectsConfiguration('gptBridge.token')) await loadToken(context);
    if (event.affectsConfiguration('gptBridge')) startPolling();
  }));
  startPolling();
}

function deactivate() {
  pollStopped = true;
  clearInterval(pollTimer);
}

module.exports = { activate, deactivate };
