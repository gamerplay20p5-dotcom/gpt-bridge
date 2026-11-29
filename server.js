#!/usr/bin/env node
/**
 * gpt-bridge - servidor local que expoe as pastas escolhidas para a extensao
 * do navegador. Sem dependencias externas: so o core do Node.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const readline = require('readline');
const { spawn } = require('child_process');
const { createAiService } = require('./ai');
const { createDeepOps } = require('./deep-ops');

const CONFIG_PATH = path.join(__dirname, 'config.json');
// Arquivos internos do bridge: nenhuma operacao (nem a IA) le ou escreve neles,
// mesmo que a pasta do bridge esteja liberada ou o modo seja full_access.
const PROTEGIDOS = [
  path.join(__dirname, 'ai'),
  path.join(__dirname, 'data'),
  path.join(__dirname, 'secrets.json'),
  CONFIG_PATH,
];

/**
 * Le o config tolerando BOM. Editores do Windows (e o proprio PowerShell com
 * Set-Content -Encoding utf8) gravam um BOM na frente do arquivo, e o
 * JSON.parse morre nele com uma mensagem que nao ajuda ninguem.
 */
function lerConfig() {
  // Primeira execucao (ex.: repositorio recem-clonado): parte do exemplo.
  const exemplo = path.join(__dirname, 'config.example.json');
  if (!fs.existsSync(CONFIG_PATH) && fs.existsSync(exemplo)) {
    fs.copyFileSync(exemplo, CONFIG_PATH);
  }
  let texto;
  try {
    texto = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    console.error('Nao consegui ler ' + CONFIG_PATH + ': ' + e.message);
    process.exit(1);
  }
  if (texto.charCodeAt(0) === 0xfeff) texto = texto.slice(1);
  try {
    return JSON.parse(texto);
  } catch (e) {
    console.error('');
    console.error('  config.json esta invalido: ' + e.message);
    console.error('  Abra ' + CONFIG_PATH + ' e conserte o JSON.');
    console.error('');
    process.exit(1);
  }
}

const cfg = lerConfig();

// Gera o token na primeira execucao e grava de volta no config.
if (!cfg.token) {
  cfg.token = crypto.randomBytes(24).toString('hex');
  saveConfig();
}

function saveConfig() {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
}

let ROOTS = (Array.isArray(cfg.roots) ? cfg.roots : []).map((r) => path.resolve(r));
const BACKUP_DIR = path.join(__dirname, 'backups');
const RUNTIME_DIR = path.join(__dirname, '.runtime');
const RESPONSE_DIR = path.join(RUNTIME_DIR, 'responses');
const RESULT_DIR = path.join(RUNTIME_DIR, 'results');
const RESULT_INLINE_LIMIT = Math.max(12000, Math.min(Number(cfg.resultInlineLimit) || 60000, 500000));
const RESPONSE_PREVIEW_CHARS = 4000;
const SKIP_DIRS = new Set(['node_modules', '.git', 'backups', '.runtime', '.vs', 'dist', 'build', '__pycache__']);
const ACCESS_MODES = new Set(['scoped', 'read_all', 'full_access']);

function safeFilePart(value) {
  return String(value || 'result')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 90) || 'result';
}

async function gravarResultadoRuntime(kind, id, content, extension = 'txt') {
  const dir = kind === 'response' ? RESPONSE_DIR : RESULT_DIR;
  await fsp.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const ext = /^[a-z0-9]+$/i.test(String(extension || '')) ? String(extension).toLowerCase() : 'txt';
  const file = path.join(dir, stamp + '__' + safeFilePart(id) + '.' + ext);
  await fsp.writeFile(file, String(content == null ? '' : content), 'utf8');
  return file;
}

function revisaoTexto(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 20);
}

async function compactarResultadoSeGrande(opName, result) {
  const json = JSON.stringify(result);
  if (json == null) return result;
  if (Buffer.byteLength(json, 'utf8') <= RESULT_INLINE_LIMIT) return result;

  const file = await gravarResultadoRuntime('result', opName, json, 'json');
  return {
    spooled: true,
    format: 'json',
    file,
    bytes: Buffer.byteLength(json, 'utf8'),
    preview: json.slice(0, RESPONSE_PREVIEW_CHARS),
    hint: 'Resultado grande salvo em arquivo. Use read com start/end nesse caminho para continuar sem colar tudo no chat.',
  };
}

// Compatibilidade com configs antigas: o modo padrao continua restrito as roots.
if (!ACCESS_MODES.has(cfg.accessMode)) {
  cfg.accessMode = 'scoped';
  saveConfig();
}

function accessMode() {
  return ACCESS_MODES.has(cfg.accessMode) ? cfg.accessMode : 'scoped';
}

function canReadAnywhere() {
  const mode = accessMode();
  return mode === 'read_all' || mode === 'full_access';
}

function canWriteAnywhere() {
  return accessMode() === 'full_access';
}

function accessInfo() {
  return {
    mode: accessMode(),
    readAll: canReadAnywhere(),
    writeAll: canWriteAnywhere() && cfg.allowWrite === true,
    allowWrite: cfg.allowWrite === true,
  };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- seguranca de caminho -------------------------------------------------

const ADMIN_OPS = new Set(['addRoot', 'removeRoot', 'setAccess', 'aiSetKey']);

function ehProtegido(alvo) {
  const n = normalizar(path.resolve(alvo));
  return PROTEGIDOS.some((p) => {
    const r = normalizar(p);
    return n === r || n.startsWith(r + path.sep);
  });
}

/** Comparacao de token em tempo constante. */
function tokenConfere(recebido) {
  if (typeof recebido !== 'string') return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(cfg.token);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** O Windows nao diferencia maiuscula de minuscula em caminho. */
function normalizar(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function dentroDeAlgumaRoot(alvo) {
  const n = normalizar(alvo);
  return ROOTS.some((root) => {
    const r = normalizar(root);
    return n === r || n.startsWith(r + path.sep);
  });
}

/**
 * Resolve um caminho pedido e garante que ele fica dentro de alguma root.
 *
 * A checagem e feita DUAS vezes: no caminho literal e no caminho real. Sem a
 * segunda, um symlink ou junction plantado dentro de uma pasta liberada seria
 * um tunel para qualquer lugar do disco, porque o texto do caminho continua
 * comecando com a root.
 */
function safeResolve(input, { write = false } = {}) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new HttpError(400, 'caminho vazio');
  }

  const expanded = input.replace(/^~(?=[\\/]|$)/, os.homedir());
  const baseRelativa = ROOTS[0] || os.homedir();
  const abs = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseRelativa, expanded);

  if (ehProtegido(abs)) {
    throw new HttpError(403, 'arquivo interno do bridge (config, chave, historico): acesso bloqueado');
  }

  const dentroDasRoots = dentroDeAlgumaRoot(abs);
  const acessoGlobalPermitido = write ? canWriteAnywhere() : canReadAnywhere();

  if (!dentroDasRoots && !acessoGlobalPermitido) {
    const tipo = write ? 'escrita' : 'leitura';
    throw new HttpError(403, tipo + ' fora das pastas permitidas: ' + abs);
  }

  // O arquivo pode ainda nao existir (write, mkdir): nesse caso resolvemos o
  // ancestral mais proximo que ja existe. No modo restrito a checagem do caminho
  // real evita que symlinks/junctions virem tuneis para fora das roots.
  let paraChecar = abs;
  while (paraChecar && !fs.existsSync(paraChecar)) {
    const pai = path.dirname(paraChecar);
    if (pai === paraChecar) break;
    paraChecar = pai;
  }

  if (!acessoGlobalPermitido) {
    try {
      const real = fs.realpathSync.native(paraChecar);
      if (ehProtegido(real)) {
        throw new HttpError(403, 'o caminho aponta para um arquivo interno do bridge (link)');
      }
      if (!dentroDeAlgumaRoot(real)) {
        throw new HttpError(403, 'o caminho aponta para fora das pastas permitidas (link): ' + real);
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      // Sem conseguir resolver o caminho real, fica so a checagem literal.
    }
  }

  return abs;
}

function requireWrite() {
  if (!cfg.allowWrite) throw new HttpError(403, 'escrita desativada no config.json');
}

/** Nome livre na pasta de destino. Dois backups no mesmo segundo colidiam. */
async function nomeLivre(dir, base) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let dest = path.join(dir, stamp + '__' + base);
  let n = 1;
  while (fs.existsSync(dest)) {
    dest = path.join(dir, stamp + '__' + n++ + '__' + base);
  }
  return dest;
}

async function backup(file) {
  if (!cfg.backups || !fs.existsSync(file)) return null;
  await fsp.mkdir(BACKUP_DIR, { recursive: true });
  const dest = await nomeLivre(BACKUP_DIR, path.basename(file));
  await fsp.copyFile(file, dest);
  return dest;
}

function looksBinary(text) {
  return text.indexOf('\u0000') !== -1;
}

function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

// --- operacoes ------------------------------------------------------------

async function detectarUnidades() {
  if (process.platform !== 'win32') return ['/'];
  const unidades = [];
  for (let i = 65; i <= 90; i++) {
    const raiz = String.fromCharCode(i) + ':\\';
    try {
      await fsp.access(raiz, fs.constants.R_OK);
      unidades.push(raiz);
    } catch {}
  }
  return unidades;
}

// --- Roblox Studio MCP ---------------------------------------------------
// O Studio MCP e um servidor MCP stdio oficial embutido no Roblox Studio.
// Mantemos um unico processo vivo e multiplexamos JSON-RPC por id para que
// chamadas sucessivas nao precisem refazer o handshake.
const ROBLOX_MCP_BAT = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Roblox', 'mcp.bat');
const ROBLOX_MCP_PROTOCOLS = ['2025-06-18', '2025-03-26'];
const ROBLOX_MCP_TIMEOUT_MS = 30000;

let robloxMcp = null;
let robloxMcpStarting = null;
let robloxMcpNextId = 1;

function resetRobloxMcp(reason) {
  const atual = robloxMcp;
  robloxMcp = null;
  robloxMcpStarting = null;
  if (!atual) return;

  const erro = new Error(reason || 'Roblox Studio MCP desconectado');
  for (const { reject, timer } of atual.pending.values()) {
    clearTimeout(timer);
    reject(erro);
  }
  atual.pending.clear();

  try {
    if (atual.proc && !atual.proc.killed) atual.proc.kill();
  } catch {}
}

function mcpSendNotification(method, params = {}) {
  if (!robloxMcp || !robloxMcp.proc || robloxMcp.proc.killed) {
    throw new HttpError(503, 'Roblox Studio MCP nao esta conectado');
  }
  const msg = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
  robloxMcp.proc.stdin.write(msg, 'utf8');
}

function mcpRequest(method, params = {}, timeoutMs = ROBLOX_MCP_TIMEOUT_MS) {
  if (!robloxMcp || !robloxMcp.proc || robloxMcp.proc.killed) {
    return Promise.reject(new HttpError(503, 'Roblox Studio MCP nao esta conectado'));
  }

  const id = robloxMcpNextId++;
  const msg = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (robloxMcp) robloxMcp.pending.delete(id);
      reject(new HttpError(504, 'timeout do Roblox Studio MCP em ' + method));
    }, Math.min(Math.max(Number(timeoutMs) || ROBLOX_MCP_TIMEOUT_MS, 1000), 120000));

    robloxMcp.pending.set(id, { resolve, reject, timer });
    robloxMcp.proc.stdin.write(msg, 'utf8', (err) => {
      if (!err) return;
      clearTimeout(timer);
      if (robloxMcp) robloxMcp.pending.delete(id);
      reject(new HttpError(503, 'falha ao escrever no Roblox Studio MCP: ' + err.message));
    });
  });
}

async function iniciarRobloxMcp() {
  if (robloxMcp && robloxMcp.ready) return robloxMcp;
  if (robloxMcpStarting) return robloxMcpStarting;

  robloxMcpStarting = (async () => {
    if (!fs.existsSync(ROBLOX_MCP_BAT)) {
      throw new HttpError(404, 'mcp.bat do Roblox Studio nao encontrado: ' + ROBLOX_MCP_BAT);
    }

    const proc = spawn('cmd.exe', ['/d', '/s', '/c', ROBLOX_MCP_BAT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const state = {
      proc,
      ready: false,
      pending: new Map(),
      stderr: [],
      protocolVersion: null,
      serverInfo: null,
    };
    robloxMcp = state;

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      const texto = String(chunk || '').trim();
      if (!texto) return;
      state.stderr.push(texto);
      if (state.stderr.length > 20) state.stderr.shift();
    });

    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const texto = String(line || '').trim();
      if (!texto) return;

      let msg;
      try {
        msg = JSON.parse(texto);
      } catch {
        // O protocolo stdio usa uma mensagem JSON-RPC por linha. Linhas que nao
        // forem JSON ficam apenas no stderr/debug do processo e nao quebram a sessao.
        state.stderr.push('stdout nao-JSON: ' + texto.slice(0, 500));
        if (state.stderr.length > 20) state.stderr.shift();
        return;
      }

      if (msg.id == null) return; // notificacao/evento do servidor
      const pending = state.pending.get(msg.id);
      if (!pending) return;
      state.pending.delete(msg.id);
      clearTimeout(pending.timer);

      if (msg.error) {
        const detalhe = msg.error.message || JSON.stringify(msg.error);
        pending.reject(new HttpError(502, 'MCP ' + detalhe));
      } else {
        pending.resolve(msg.result);
      }
    });

    const falhou = (motivo) => {
      if (robloxMcp === state) resetRobloxMcp(motivo);
    };
    proc.on('error', (e) => falhou('falha ao iniciar StudioMCP: ' + e.message));
    proc.on('exit', (code, signal) => {
      falhou('StudioMCP encerrou (code=' + code + ', signal=' + signal + ')');
    });

    let inicializado = null;
    let ultimoErro = null;
    for (const protocolVersion of ROBLOX_MCP_PROTOCOLS) {
      try {
        inicializado = await mcpRequest('initialize', {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: 'gpt-bridge', version: '2.5.0' },
        }, 15000);
        break;
      } catch (e) {
        ultimoErro = e;
      }
    }
    if (!inicializado) {
      const stderr = state.stderr.slice(-5).join(' | ');
      resetRobloxMcp('falha no handshake MCP');
      throw new HttpError(502, 'nao consegui inicializar Roblox Studio MCP: ' + (ultimoErro?.message || 'erro desconhecido') + (stderr ? ' | ' + stderr : ''));
    }

    state.protocolVersion = inicializado.protocolVersion || null;
    state.serverInfo = inicializado.serverInfo || null;
    mcpSendNotification('notifications/initialized', {});
    state.ready = true;
    robloxMcpStarting = null;
    return state;
  })().catch((e) => {
    robloxMcpStarting = null;
    if (robloxMcp && !robloxMcp.ready) resetRobloxMcp(e.message);
    throw e;
  });

  return robloxMcpStarting;
}

async function chamarRobloxMcp(toolName, args = {}, timeoutMs) {
  if (typeof toolName !== 'string' || !toolName.trim()) {
    throw new HttpError(400, 'informe tool para robloxMcpCall');
  }
  await iniciarRobloxMcp();
  return mcpRequest('tools/call', {
    name: toolName,
    arguments: args && typeof args === 'object' ? args : {},
  }, timeoutMs);
}

// --- ponte nativa do VS Code ---------------------------------------------
// A extensao do VS Code busca pedidos nesta fila pelo mesmo endpoint
// autenticado. O pedido do navegador fica aguardando ate a extensao responder.
const vscodeQueue = [];
const vscodeWaiters = new Map();
const vscodePollWaiters = [];
let vscodeNextId = 1;

const chatQueue = [];
const chatWaiters = new Map();
const chatPollWaiters = [];
let chatNextId = 1;

function entregarOuEnfileirar(queue, pollWaiters, task) {
  const waiter = pollWaiters.shift();
  if (waiter) {
    clearTimeout(waiter.timer);
    waiter.resolve(task);
    return;
  }
  queue.push(task);
}

function aguardarFila(queue, pollWaiters, waitMs = 0) {
  if (queue.length) return Promise.resolve(queue.shift());
  const limite = Math.min(Math.max(Number(waitMs) || 0, 0), 30000);
  if (!limite) return Promise.resolve(null);

  return new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const index = pollWaiters.indexOf(waiter);
      if (index >= 0) pollWaiters.splice(index, 1);
      resolve(null);
    }, limite);
    pollWaiters.push(waiter);
  });
}

function delegarVscode(action, args = {}, timeoutMs = 30000) {
  if (typeof action !== 'string' || !action.trim()) {
    throw new HttpError(400, 'informe action para vscode');
  }

  const id = 'vscode-' + Date.now().toString(36) + '-' + vscodeNextId++;
  const limite = Math.min(Math.max(Number(timeoutMs) || 30000, 1000), 120000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      vscodeWaiters.delete(id);
      reject(new HttpError(504, 'timeout aguardando a extensao do VS Code'));
    }, limite);
    vscodeWaiters.set(id, { resolve, reject, timer });
    entregarOuEnfileirar(vscodeQueue, vscodePollWaiters, { id, action, args });
  });
}

function responderVscode(id, ok, result, error) {
  const waiter = vscodeWaiters.get(id);
  if (!waiter) return false;
  vscodeWaiters.delete(id);
  clearTimeout(waiter.timer);
  if (ok) waiter.resolve(result);
  else waiter.reject(new HttpError(502, error || 'a extensao do VS Code recusou o pedido'));
  return true;
}

function enviarChat(message, conversationId, provider, timeoutMs = 120000, transport = 'inline') {
  if (typeof message !== 'string' || !message.trim()) {
    throw new HttpError(400, 'mensagem vazia');
  }
  const id = 'chat-' + Date.now().toString(36) + '-' + chatNextId++;
  const limite = Math.min(Math.max(Number(timeoutMs) || 120000, 5000), 600000);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chatWaiters.delete(id);
      reject(new HttpError(504, 'timeout aguardando resposta do chat do navegador'));
    }, limite);
    chatWaiters.set(id, {
      resolve,
      reject,
      timer,
      transport: transport === 'file' ? 'file' : 'inline',
    });
    entregarOuEnfileirar(chatQueue, chatPollWaiters, {
      id,
      message,
      conversationId: conversationId || null,
      provider: provider || 'auto',
    });
  });
}

async function responderChat(id, ok, result, error) {
  const waiter = chatWaiters.get(id);
  if (!waiter) return false;
  chatWaiters.delete(id);
  clearTimeout(waiter.timer);

  if (!ok) {
    waiter.reject(new HttpError(502, error || 'o conector do navegador recusou a mensagem'));
    return true;
  }

  if (waiter.transport === 'file') {
    const text = typeof result === 'string'
      ? result
      : (result && typeof result.text === 'string' ? result.text : JSON.stringify(result, null, 2));
    const file = await gravarResultadoRuntime('response', id, text, 'txt');
    waiter.resolve({
      file,
      bytes: Buffer.byteLength(text, 'utf8'),
      provider: result && result.provider,
      tabId: result && result.tabId,
      preview: text.slice(0, RESPONSE_PREVIEW_CHARS),
    });
    return true;
  }

  waiter.resolve(result);
  return true;
}

// Servico da API. As ferramentas do modelo chamam o mesmo objeto `ops`, entao
// passam por safeResolve, roots e accessMode como qualquer outro pedido.
const ai = createAiService({
  rootDir: __dirname,
  getConfig: () => cfg.ai,
  executeOp: (nome, args) => ops[nome](args),
});

const ops = {
  async aiChat({ message, conversationId, model }) {
    return ai.chat({ message, conversationId, model });
  },

  async aiModels() {
    return ai.models();
  },

  async aiStatus() {
    return ai.status();
  },

  async aiUsage() {
    return ai.usage();
  },

  async aiConversations() {
    return { conversations: await ai.listConversations() };
  },

  async aiConversation({ id }) {
    return ai.getConversation({ id });
  },

  // So pelo popup/pagina local (ADMIN_OPS). Nunca devolve a chave.
  async aiSetKey({ key }) {
    return ai.setKey({ key });
  },

  async robloxMcpStatus() {
    const state = await iniciarRobloxMcp();
    return {
      connected: !!state.ready,
      protocolVersion: state.protocolVersion,
      serverInfo: state.serverInfo,
      executable: ROBLOX_MCP_BAT,
      stderr: state.stderr.slice(-5),
    };
  },

  async robloxMcpTools() {
    await iniciarRobloxMcp();
    const result = await mcpRequest('tools/list', {}, 20000);
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    return {
      count: tools.length,
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    };
  },

  async robloxMcpCall({ tool, arguments: args, timeoutMs }) {
    const result = await chamarRobloxMcp(tool, args || {}, timeoutMs);
    return {
      tool,
      result,
    };
  },

  async vscode({ action, args = {}, timeoutMs }) {
    return delegarVscode(action, args, timeoutMs);
  },

  // Operacoes internas usadas apenas pela extensao nativa do VS Code.
  // O long-poll reduz a latencia sem ficar martelando o servidor a cada 200/500 ms.
  async vscodePoll({ waitMs = 25000 } = {}) {
    return { task: await aguardarFila(vscodeQueue, vscodePollWaiters, waitMs) };
  },

  async vscodeResult({ id, ok, result, error }) {
    if (typeof id !== 'string' || !id.startsWith('vscode-')) {
      throw new HttpError(400, 'id de tarefa VS Code invalido');
    }
    return { accepted: responderVscode(id, ok === true, result, error) };
  },

  async chatSend({ message, conversationId, provider, timeoutMs, transport, model }) {
    // provider "openai" vai direto pela API, sem passar pela aba do navegador.
    if (provider === 'openai') {
      return ai.chat({ message, conversationId, model });
    }
    return enviarChat(message, conversationId, provider, timeoutMs, transport);
  },

  async chatPoll({ waitMs = 25000 } = {}) {
    return { task: await aguardarFila(chatQueue, chatPollWaiters, waitMs) };
  },

  async chatResult({ id, ok, result, error }) {
    if (typeof id !== 'string' || !id.startsWith('chat-')) {
      throw new HttpError(400, 'id de mensagem de chat invalido');
    }
    return { accepted: await responderChat(id, ok === true, result, error) };
  },

  async roots() {
    return { roots: ROOTS, access: accessInfo() };
  },

  async setAccess({ mode }) {
    if (!ACCESS_MODES.has(mode)) {
      throw new HttpError(400, 'modo invalido. Use scoped, read_all ou full_access');
    }
    cfg.accessMode = mode;
    saveConfig();
    return { access: accessInfo() };
  },

  async drives() {
    if (!canReadAnywhere()) {
      throw new HttpError(403, 'ative Ver tudo ou Acesso total no popup para listar unidades');
    }
    const drives = await detectarUnidades();
    return { drives, count: drives.length, access: accessInfo() };
  },

  async addRoot({ path: p }) {
    if (!p) throw new HttpError(400, 'informe o caminho da pasta');
    const dir = path.resolve(p.replace(/^~(?=[\\/]|$)/, os.homedir()));
    const st = await fsp.stat(dir).catch(() => {
      throw new HttpError(404, 'pasta nao encontrada: ' + dir);
    });
    if (!st.isDirectory()) throw new HttpError(400, 'isso nao e uma pasta');
    if (!ROOTS.includes(dir)) {
      cfg.roots.push(dir.replace(/\\/g, '/'));
      ROOTS = cfg.roots.map((r) => path.resolve(r));
      saveConfig();
    }
    return { roots: ROOTS };
  },

  async removeRoot({ path: p }) {
    const dir = path.resolve(p || '');
    cfg.roots = cfg.roots.filter((r) => path.resolve(r) !== dir);
    ROOTS = cfg.roots.map((r) => path.resolve(r));
    saveConfig();
    return { roots: ROOTS };
  },

  async list({ path: p = '.', depth = 1, includeSize = false }) {
    const dir = safeResolve(p);
    const out = [];
    const limit = Math.min(Number(depth) || 1, 6);

    async function walk(current, level, prefix) {
      let entries;
      try {
        entries = await fsp.readdir(current, { withFileTypes: true });
      } catch (e) {
        throw new HttpError(404, 'nao consegui ler ' + current + ': ' + e.code);
      }
      entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (out.length >= 2000) return;
        if (entry.isSymbolicLink()) continue;
        const rel = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isDirectory()) {
          out.push({ type: 'dir', path: rel });
          if (level > 1 && !SKIP_DIRS.has(entry.name) && !ehProtegido(path.join(current, entry.name))) {
            await walk(path.join(current, entry.name), level - 1, rel);
          }
        } else {
          if (includeSize) {
            let size = null;
            try {
              size = (await fsp.stat(path.join(current, entry.name))).size;
            } catch {}
            out.push({ type: 'file', path: rel, size });
          } else {
            out.push({ type: 'file', path: rel });
          }
        }
      }
    }

    await walk(dir, limit, '');
    return { base: dir, count: out.length, entries: out };
  },

  async read({ path: p, start, end, lineNumbers = false }) {
    const r = await ops.readRaw({ path: p, start, end });
    if (lineNumbers && typeof r.content === 'string') {
      // Prefixa "N| " em cada linha: ideal para depois editar por numero de linha.
      const first = r.from || 1;
      r.content = r.content.split('\n').map((l, i) => (first + i) + '| ' + l.replace(/\r$/, '')).join('\n');
      r.numbered = true;
    }
    return r;
  },

  async readRaw({ path: p, start, end }) {
    const file = safeResolve(p);
    const st = await fsp.stat(file).catch(() => {
      throw new HttpError(404, 'arquivo nao encontrado: ' + file);
    });
    if (st.isDirectory()) throw new HttpError(400, 'isso e uma pasta, use list');

    // No modo full_access, o usuario optou por permitir leituras completas.
    // Os modos restritos continuam protegidos pelo limite configuravel.
    if (start == null) {
      if (accessMode() !== 'full_access' && st.size > cfg.maxReadBytes) {
        throw new HttpError(413, 'arquivo grande (' + st.size + ' bytes). Use start/end para ler por partes.');
      }
      const raw = await fsp.readFile(file, 'utf8');
      const lines = raw.split(/\r?\n/);
      return {
        path: file,
        size: st.size,
        lines: lines.length,
        from: 1,
        to: lines.length,
        revision: revisaoTexto(raw),
        content: raw,
      };
    }

    // Para arquivos grandes, nao leia tudo so para devolver algumas linhas.
    // O stream e encerrado assim que alcanca a ultima linha solicitada.
    const from = Math.max(1, Number(start) || 1);
    const requestedEnd = end != null ? Number(end) : from + 400;
    const toWanted = Math.max(from, Math.min(requestedEnd || from + 400, from + 2000));
    const input = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    const selected = [];
    let lineNo = 0;

    try {
      for await (const line of rl) {
        lineNo++;
        if (lineNo >= from) selected.push(line);
        if (lineNo >= toWanted) {
          rl.close();
          input.destroy();
          break;
        }
      }
    } finally {
      rl.close();
      input.destroy();
    }

    const actualTo = selected.length ? from + selected.length - 1 : from - 1;
    return {
      path: file,
      size: st.size,
      lines: lineNo < toWanted ? lineNo : null,
      from,
      to: actualTo,
      partial: true,
      content: selected.join('\n'),
    };
  },

  async readMany({ items }) {
    if (!Array.isArray(items) || !items.length) {
      throw new HttpError(400, 'items precisa ser uma lista nao vazia');
    }
    if (items.length > 20) throw new HttpError(400, 'readMany aceita no maximo 20 arquivos por chamada');

    // Em paralelo: a ordem do resultado acompanha a ordem do pedido.
    const results = await Promise.all(items.map(async (item) => {
      if (!item || typeof item.path !== 'string') return { ok: false, error: 'item sem path valido' };
      try {
        const result = await ops.read({ path: item.path, start: item.start, end: item.end, lineNumbers: item.lineNumbers });
        return { ok: true, ...result };
      } catch (error) {
        return { ok: false, path: item.path, error: error.message };
      }
    }));
    return { count: results.length, results };
  },

  async write({ path: p, content }) {
    requireWrite();
    const file = safeResolve(p, { write: true });
    if (typeof content !== 'string') throw new HttpError(400, 'content precisa ser string');
    const bak = await backup(file);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, content, 'utf8');
    return { path: file, bytes: Buffer.byteLength(content), backup: bak };
  },

  async append({ path: p, content }) {
    requireWrite();
    const file = safeResolve(p, { write: true });
    if (typeof content !== 'string') throw new HttpError(400, 'content precisa ser string');
    const bak = await backup(file);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.appendFile(file, content, 'utf8');
    return { path: file, appended: Buffer.byteLength(content), backup: bak };
  },

  /** Substituicao exata de texto, no estilo de um editor. */
  async edit({ path: p, find, replace, all = false, expectedRevision }) {
    requireWrite();
    const file = safeResolve(p, { write: true });
    const original = await fsp.readFile(file, 'utf8').catch(() => {
      throw new HttpError(404, 'arquivo nao encontrado: ' + file);
    });
    const currentRevision = revisaoTexto(original);
    if (expectedRevision && expectedRevision !== currentRevision) {
      throw new HttpError(409, 'arquivo mudou desde a leitura; leia novamente antes de editar');
    }
    if (typeof find !== 'string' || !find) throw new HttpError(400, 'find vazio');
    if (typeof replace !== 'string') throw new HttpError(400, 'replace precisa ser string');
    const occurrences = original.split(find).length - 1;
    if (occurrences === 0) throw new HttpError(422, 'texto "find" nao encontrado no arquivo');
    if (occurrences > 1 && !all) {
      throw new HttpError(422, '"find" aparece ' + occurrences + ' vezes. Use all:true ou um trecho maior.');
    }
    // Replacer em funcao: com string, "$&" ou "$1" no texto novo seriam interpretados.
    const updated = all ? original.split(find).join(replace) : original.replace(find, () => replace);
    const bak = await backup(file);
    await fsp.writeFile(file, updated, 'utf8');
    return {
      path: file,
      replaced: all ? occurrences : 1,
      backup: bak,
      revision: revisaoTexto(updated),
    };
  },

  async mkdir({ path: p }) {
    requireWrite();
    const dir = safeResolve(p, { write: true });
    await fsp.mkdir(dir, { recursive: true });
    return { path: dir, created: true };
  },

  /** Nunca apaga de verdade: move para backups/trash. */
  async remove({ path: p }) {
    requireWrite();
    const target = safeResolve(p, { write: true });
    if (path.dirname(target) === target) {
      throw new HttpError(403, 'nao da para remover a raiz de uma unidade');
    }
    if (dentroDeAlgumaRoot(target) && ROOTS.some((r) => normalizar(r) === normalizar(target))) {
      throw new HttpError(403, 'nao da para remover uma pasta raiz');
    }
    const trash = path.join(BACKUP_DIR, 'trash');
    await fsp.mkdir(trash, { recursive: true });
    const dest = await nomeLivre(trash, path.basename(target));
    try {
      await fsp.rename(target, dest);
    } catch (e) {
      // rename nao atravessa unidades: se a pasta liberada estiver em outro
      // drive, copia e apaga em vez de falhar.
      if (e.code !== 'EXDEV') throw e;
      await fsp.cp(target, dest, { recursive: true });
      await fsp.rm(target, { recursive: true, force: true });
    }
    return { path: target, movedTo: dest, nota: 'movido para a lixeira, nao apagado' };
  },

  /** Busca por conteudo dentro dos arquivos, com orçamento de I/O. */
  async search({ query, path: p = '.', glob, maxResults = 100, regex = false, maxFiles = 4000, maxBytes = 25000000, timeoutMs = 8000 }) {
    const base = safeResolve(p);
    if (!query) throw new HttpError(400, 'query vazia');
    const re = regex ? new RegExp(query, 'i') : null;
    const needle = String(query).toLowerCase();
    const globRe = glob ? globToRegExp(glob) : null;
    const hits = [];
    const cap = Math.min(Number(maxResults) || 100, 500);
    const fileBudget = Math.min(Math.max(Number(maxFiles) || 4000, 1), 20000);
    const byteBudget = Math.min(Math.max(Number(maxBytes) || 25000000, 1000000), 200000000);
    const timeBudget = Math.min(Math.max(Number(timeoutMs) || 8000, 1000), 30000);
    const startedAt = Date.now();
    let scannedFiles = 0;
    let scannedBytes = 0;
    let truncated = false;

    function budgetExhausted() {
      if (hits.length >= cap) return true;
      if (scannedFiles >= fileBudget || scannedBytes >= byteBudget || Date.now() - startedAt >= timeBudget) {
        truncated = true;
        return true;
      }
      return false;
    }

    async function walk(dir) {
      if (budgetExhausted()) return;
      let entries = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (budgetExhausted()) return;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !ehProtegido(full)) await walk(full);
          continue;
        }
        if (ehProtegido(full)) continue;
        if (globRe && !globRe.test(entry.name)) continue;
        let st;
        try {
          st = await fsp.stat(full);
        } catch {
          continue;
        }
        if (st.size > 2000000) continue;
        if (scannedBytes + st.size > byteBudget) {
          truncated = true;
          return;
        }
        scannedFiles++;
        scannedBytes += st.size;
        let text;
        try {
          text = await fsp.readFile(full, 'utf8');
        } catch {
          continue;
        }
        if (looksBinary(text)) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const hit = re ? re.test(lines[i]) : lines[i].toLowerCase().includes(needle);
          if (hit) {
            hits.push({
              file: path.relative(base, full).replace(/\\/g, '/'),
              line: i + 1,
              text: lines[i].trim().slice(0, 300),
            });
            if (hits.length >= cap) return;
          }
        }
      }
    }

    await walk(base);
    return {
      base,
      matches: hits.length,
      hits,
      scannedFiles,
      scannedBytes,
      truncated,
      elapsedMs: Date.now() - startedAt,
    };
  },

  /** Busca por nome de arquivo, com limite de varredura. */
  async find({ pattern, path: p = '.', maxResults = 200, maxEntries = 12000, timeoutMs = 6000 }) {
    const base = safeResolve(p);
    if (!pattern) throw new HttpError(400, 'pattern vazio');
    const re = globToRegExp(pattern);
    const out = [];
    const cap = Math.min(Number(maxResults) || 200, 1000);
    const entryBudget = Math.min(Math.max(Number(maxEntries) || 12000, 100), 100000);
    const timeBudget = Math.min(Math.max(Number(timeoutMs) || 6000, 1000), 30000);
    const startedAt = Date.now();
    let scannedEntries = 0;
    let truncated = false;

    function budgetExhausted() {
      if (out.length >= cap) return true;
      if (scannedEntries >= entryBudget || Date.now() - startedAt >= timeBudget) {
        truncated = true;
        return true;
      }
      return false;
    }

    async function walk(dir) {
      if (budgetExhausted()) return;
      let entries = [];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (budgetExhausted()) return;
        scannedEntries++;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name) && !ehProtegido(full)) await walk(full);
        } else if (re.test(entry.name) && !ehProtegido(full)) {
          out.push(path.relative(base, full).replace(/\\/g, '/'));
        }
      }
    }

    await walk(base);
    return {
      base,
      count: out.length,
      files: out,
      scannedEntries,
      truncated,
      elapsedMs: Date.now() - startedAt,
    };
  },

  async stat({ path: p }) {
    const target = safeResolve(p);
    const st = await fsp.stat(target).catch(() => {
      throw new HttpError(404, 'nao encontrado');
    });
    return {
      path: target,
      type: st.isDirectory() ? 'dir' : 'file',
      size: st.size,
      modified: st.mtime.toISOString(),
    };
  },
};

// Leitura profunda e edicao avancada (outline, summary, grep, patch, refactor...).
const deep = createDeepOps({
  safeResolve, requireWrite, backup, revisaoTexto, ehProtegido, HttpError,
  SKIP_DIRS, ops, nomeLivre, cfg, BACKUP_DIR,
});
for (const nome of Object.keys(deep)) {
  if (nome !== 'pruneNow') ops[nome] = deep[nome];
}

// --- HTTP -----------------------------------------------------------------

function corsHeaders(origin) {
  const allowed = cfg.allowedOrigins.includes(origin) || /^chrome-extension:\/\//.test(origin || '');
  return {
    'Access-Control-Allow-Origin': allowed ? origin : cfg.allowedOrigins[0],
    'Access-Control-Allow-Headers': 'content-type, x-bridge-token, x-bridge-admin',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function send(res, status, body, origin) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...corsHeaders(origin),
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }

  // Defesa contra DNS rebinding: um site qualquer pode fazer um dominio apontar
  // para 127.0.0.1 e falar com este servidor pelo navegador. O header Host
  // denuncia isso, porque so o endereco local e aceito aqui.
  const host = (req.headers.host || '').toLowerCase();
  const hostOk = host === '127.0.0.1:' + cfg.port || host === 'localhost:' + cfg.port;
  if (!hostOk) {
    return send(res, 403, { ok: false, error: 'host nao permitido: ' + host }, origin);
  }

  if (req.method === 'GET' && req.url === '/ping') {
    // Sem token nao vai a lista de pastas: isso e informacao sobre a maquina.
    return send(res, 200, { ok: true, service: 'gpt-bridge' }, origin);
  }

  if (req.method !== 'POST' || req.url !== '/rpc') {
    return send(res, 404, { ok: false, error: 'use POST /rpc' }, origin);
  }

  if (!tokenConfere(req.headers['x-bridge-token'])) {
    return send(res, 401, { ok: false, error: 'token invalido' }, origin);
  }

  // Acumula BUFFERS, nao strings. Somar chunks como texto parte um caractere
  // multibyte em duas metades quando ele cai na fronteira entre dois chunks, e
  // o acento chega corrompido do outro lado.
  const pedacos = [];
  let recebido = 0;
  let grandeDemais = false;

  req.on('data', (chunk) => {
    if (grandeDemais) return;
    recebido += chunk.length;
    if (recebido > 20000000) {
      grandeDemais = true;
      send(res, 413, { ok: false, error: 'corpo grande demais (limite 20 MB)' }, origin);
      return;
    }
    pedacos.push(chunk);
  });

  req.on('end', async () => {
    if (grandeDemais) return;
    let body;
    try {
      body = JSON.parse(Buffer.concat(pedacos).toString('utf8'));
    } catch {
      return send(res, 400, { ok: false, error: 'JSON invalido' }, origin);
    }

    // addRoot, removeRoot e setAccess mudam o alcance da ponte. So o popup pode
    // chama-las: se passassem pelo /rpc comum, um comando emitido pelo modelo
    // poderia ampliar a propria permissao e derrubar o modelo de seguranca.
    if (ADMIN_OPS.has(body.op) && req.headers['x-bridge-admin'] !== '1') {
      return send(res, 403, {
        ok: false,
        error: 'esta operacao so pode ser feita pelo popup da extensao',
      }, origin);
    }
    const op = ops[body.op];
    if (!op) {
      return send(res, 400, {
        ok: false,
        error: 'op desconhecida: ' + body.op,
        available: Object.keys(ops),
      }, origin);
    }
    const label = body.path || body.query || body.pattern || '';
    try {
      const result = await op(body);
      const resposta = await compactarResultadoSeGrande(body.op, result);
      console.log('[' + new Date().toLocaleTimeString() + '] ' + body.op + ' ' + label + ' -> ok');
      send(res, 200, { ok: true, op: body.op, result: resposta }, origin);
    } catch (e) {
      console.log('[' + new Date().toLocaleTimeString() + '] ' + body.op + ' ' + label + ' -> ERRO: ' + e.message);
      send(res, e.status || 500, { ok: false, op: body.op, error: e.message }, origin);
    }
  });
});

server.on('error', (e) => {
  console.error('');
  if (e.code === 'EADDRINUSE') {
    console.error('  A porta ' + cfg.port + ' ja esta ocupada.');
    console.error('  Provavelmente ja existe uma janela do gpt-bridge aberta.');
    console.error('  Feche a outra janela, ou troque "port" no config.json.');
  } else {
    console.error('  Erro ao subir o servidor: ' + e.message);
  }
  console.error('');
  process.exit(1);
});

server.listen(cfg.port, '127.0.0.1', () => {
  console.log('');
  console.log('  gpt-bridge rodando em http://127.0.0.1:' + cfg.port);
  console.log('');
  console.log('  Pastas liberadas:');
  ROOTS.forEach((r) => console.log('    - ' + r));
  console.log('  Modo de acesso: ' + accessMode());
  console.log('  Escrita: ' + (cfg.allowWrite ? 'LIGADA' : 'desligada'));
  console.log('');
  console.log('  TOKEN (cole na extensao):');
  console.log('  ' + cfg.token);
  console.log('');
  console.log('  Deixe esta janela aberta enquanto usar o ChatGPT.');
  console.log('');

  // Faxina em segundo plano: nao atrasa a subida do servidor.
  deep.pruneNow().then((r) => {
    if (r.backupsRemoved || r.spoolRemoved) {
      console.log('  Faxina: ' + r.backupsRemoved + ' backup(s) antigo(s) e ' + r.spoolRemoved + ' resultado(s) velho(s) removidos.');
    }
  }).catch(() => {});
});
