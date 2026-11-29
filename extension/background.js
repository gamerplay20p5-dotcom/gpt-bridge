/**
 * Service worker: unica parte da extensao que fala com o servidor local.
 * A pagina do ChatGPT e https e nao pode chamar http://127.0.0.1 por causa de
 * conteudo misto. O service worker pode.
 */

const DEFAULTS = { serverUrl: 'http://127.0.0.1:4577', token: '', autoRun: true };
let chatPolling = false;

async function settings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
}

function base(url) {
  return String(url || DEFAULTS.serverUrl).replace(/\/+$/, '');
}

async function callBridge(payload, { admin } = {}) {
  const { serverUrl, token } = await settings();
  if (!token) {
    return { ok: false, error: 'Token nao configurado. Abra o icone da extensao e cole o token que aparece na janela do servidor.' };
  }

  const headers = { 'Content-Type': 'application/json', 'x-bridge-token': token };
  // Liberar e remover pastas so vale vindo do popup. O content script nunca
  // manda este cabecalho, entao um comando escrito pelo modelo nao consegue
  // ampliar o alcance da ponte sozinho.
  if (admin) headers['x-bridge-admin'] = '1';

  let res;
  try {
    res = await fetch(base(serverUrl) + '/rpc', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
  } catch (e) {
    return {
      ok: false,
      error: 'Servidor local nao respondeu (' + base(serverUrl) + '). A janela do iniciar.bat esta aberta? Detalhe: ' + e.message,
    };
  }

  // Preserva a mensagem que o servidor mandou. Antes, um 401 ou 403 virava
  // "servidor nao esta rodando", que e falso e manda investigar o lugar errado.
  let corpo;
  try {
    corpo = await res.json();
  } catch {
    return { ok: false, error: 'Resposta ilegivel do servidor (HTTP ' + res.status + ')' };
  }

  if (!res.ok || !corpo.ok) {
    const detalhe = corpo && corpo.error ? corpo.error : 'HTTP ' + res.status;
    return { ok: false, error: detalhe, status: res.status };
  }

  return corpo;
}

async function ping() {
  const { serverUrl } = await settings();
  try {
    const res = await fetch(base(serverUrl) + '/ping');
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
    return await res.json();
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function origemAdminValida(sender) {
  // Mensagens administrativas so podem vir de uma pagina interna da propria
  // extensao. Content scripts sempre possuem sender.tab, entao continuam
  // impedidos de elevar permissoes. Em MV3 o sender.url do popup pode variar ou
  // vir ausente em alguns estados, por isso nao dependemos dele sozinho.
  if (!sender || sender.tab) return false;
  if (sender.id && sender.id !== chrome.runtime.id) return false;

  if (typeof sender.url === 'string' && sender.url) {
    return sender.url.startsWith(chrome.runtime.getURL(''));
  }

  // Sem tab + mesmo contexto da extensao: aceita popup/pagina interna.
  return true;
}

// -------------------------------------------------------------------------
// Orquestrador multi-IA entre abas
// -------------------------------------------------------------------------

const aiTabs = new Map();

function providerPelaUrl(url) {
  let host;
  try {
    host = new URL(String(url || '')).hostname.toLowerCase();
  } catch {
    return null;
  }

  if (host === 'gemini.google.com') return 'gemini';
  if (host === 'chat.deepseek.com' || host.endsWith('.deepseek.com')) return 'deepseek';
  if (host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'chat.openai.com') return 'chatgpt';
  return null;
}

async function garantirContentScript(tabId) {
  try {
    const ident = await chrome.tabs.sendMessage(tabId, { type: 'ai-identify' });
    if (ident && ident.ok) return ident;
  } catch {}

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content.css'],
    });
    const ident = await chrome.tabs.sendMessage(tabId, { type: 'ai-identify' });
    return ident && ident.ok ? ident : null;
  } catch {
    return null;
  }
}

function tabInfo(tabId) {
  return aiTabs.get(tabId) || null;
}

async function registrarAiTab(sender, provider) {
  const tabId = sender && sender.tab && sender.tab.id;
  if (tabId == null) return null;

  const anterior = aiTabs.get(tabId) || {};
  const salvo = await chrome.storage.local.get({ aiReviewerTab: 0, aiBuilderTab: 0 });
  let role = anterior.role || 'none';
  if (Number(salvo.aiReviewerTab) === tabId) role = 'reviewer';
  else if (Number(salvo.aiBuilderTab) === tabId) role = 'builder';
  else if (role !== 'none') role = 'none';

  const info = {
    tabId,
    provider: String(provider || anterior.provider || 'unknown'),
    role,
    title: (sender.tab && sender.tab.title) || anterior.title || '',
    url: (sender.tab && sender.tab.url) || anterior.url || '',
    updatedAt: Date.now(),
  };
  aiTabs.set(tabId, info);
  return info;
}

async function listarAiTabs() {
  // O service worker do MV3 pode dormir e perder o Map em memoria. Redescobre
  // as abas suportadas sempre que o popup pedir a lista, sem esperar o heartbeat.
  const candidatas = await chrome.tabs.query({});

  for (const tab of candidatas) {
    if (tab.id == null) continue;
    const providerUrl = providerPelaUrl(tab.url);
    if (!providerUrl) continue;

    // Tenta ativar o bridge, mas nao esconde a aba caso o primeiro contato
    // falhe. A URL ja basta para identifica-la e o handoff tentara ativar de
    // novo quando ela for realmente usada.
    const ident = await garantirContentScript(tab.id);

    const salvo = await chrome.storage.local.get({ aiReviewerTab: 0, aiBuilderTab: 0 });
    let role = 'none';
    if (Number(salvo.aiReviewerTab) === tab.id) role = 'reviewer';
    else if (Number(salvo.aiBuilderTab) === tab.id) role = 'builder';

    aiTabs.set(tab.id, {
      tabId: tab.id,
      provider: (ident && ident.provider) || providerUrl,
      role,
      title: tab.title || (ident && ident.title) || '',
      url: tab.url || '',
      updatedAt: Date.now(),
    });
  }

  const vivos = [];
  for (const [tabId, info] of aiTabs) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const atual = {
        ...info,
        title: tab.title || info.title,
        url: tab.url || info.url,
      };
      aiTabs.set(tabId, atual);
      vivos.push(atual);
    } catch {
      aiTabs.delete(tabId);
    }
  }
  return vivos.sort((a, b) => a.tabId - b.tabId);
}

async function definirPapel(tabId, role) {
  if (!['none', 'builder', 'reviewer'].includes(role)) {
    return { ok: false, error: 'papel invalido' };
  }
  let info = tabInfo(tabId);
  if (!info) {
    try {
      const tab = await chrome.tabs.get(tabId);
      info = {
        tabId,
        provider: 'unknown',
        role: 'none',
        title: tab.title || '',
        url: tab.url || '',
        updatedAt: Date.now(),
      };
    } catch {
      return { ok: false, error: 'aba nao encontrada' };
    }
  }

  info = { ...info, role, updatedAt: Date.now() };
  aiTabs.set(tabId, info);

  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ai-role-updated', role });
  } catch {}

  return { ok: true, tab: info };
}

async function enviarParaAi(tabId, text, meta = {}) {
  if (!Number.isInteger(tabId)) return { ok: false, error: 'tabId invalido' };
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'texto vazio' };
  if (text.length > 50000) return { ok: false, error: 'handoff grande demais (limite 50k)' };

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!providerPelaUrl(tab.url)) {
      return { ok: false, error: 'aba de destino nao pertence a um provedor suportado' };
    }

    const ident = await garantirContentScript(tabId);
    if (!ident) {
      return { ok: false, error: 'nao consegui ativar o AI Bridge na aba de destino' };
    }

    const resposta = await chrome.tabs.sendMessage(tabId, {
      type: 'ai-handoff',
      text,
      meta,
    });
    return resposta || { ok: true };
  } catch (e) {
    return { ok: false, error: 'nao consegui falar com a aba: ' + e.message };
  }
}

async function processarChat() {
  if (chatPolling) return;
  chatPolling = true;
  let nextPollDelay = 25;
  try {
    const pedido = await callBridge({ op: 'chatPoll', waitMs: 25000 });
    if (!pedido || !pedido.ok) {
      nextPollDelay = 1000;
      return;
    }
    const task = pedido && pedido.result && pedido.result.task;
    if (!task) return;

    const tabs = await listarAiTabs();
    const salvo = await chrome.storage.local.get({ aiBuilderTab: 0 });
    const preferida = Number(salvo.aiBuilderTab);
    const provider = task.provider && task.provider !== 'auto' ? task.provider : '';
    const tab = tabs.find((item) => item.tabId === preferida && (!provider || item.provider === provider))
      || tabs.find((item) => !provider || item.provider === provider);

    if (!tab) {
      await callBridge({ op: 'chatResult', id: task.id, ok: false, error: 'nenhuma aba de IA esta aberta' });
      return;
    }

    const resposta = await chrome.tabs.sendMessage(tab.tabId, {
      type: 'chat-prompt',
      text: task.message,
    });
    await callBridge({
      op: 'chatResult',
      id: task.id,
      ok: !!(resposta && resposta.ok),
      result: resposta && resposta.ok ? { text: resposta.text, provider: tab.provider, tabId: tab.tabId } : undefined,
      error: resposta && resposta.error,
    });
  } catch (error) {
    // A fila continua intacta quando o servidor ou a aba ainda esta iniciando.
    nextPollDelay = 1000;
    console.debug('[AI Bridge] chat polling:', error.message);
  } finally {
    chatPolling = false;
    // Mantem um long-poll quase continuo enquanto o service worker estiver vivo.
    // Se servidor/token estiverem indisponiveis, reduz a frequencia para evitar loop de CPU.
    // O alarm abaixo fica apenas como fallback caso o MV3 suspenda o worker.
    setTimeout(processarChat, nextPollDelay);
  }
}

chrome.alarms.create('gptBridge.chatPoll', { periodInMinutes: 0.05 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'gptBridge.chatPoll') processarChat();
});

// Primeira consulta imediata: evita esperar o primeiro disparo do alarm.
processarChat();

chrome.tabs.onRemoved.addListener((tabId) => aiTabs.delete(tabId));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'bridge-call') {
    callBridge(msg.payload).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'bridge-admin') {
    if (!origemAdminValida(sender)) {
      sendResponse({ ok: false, error: 'operacao administrativa recusada: use o popup da extensao' });
      return false;
    }
    callBridge(msg.payload, { admin: true }).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'bridge-ping') {
    ping().then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'bridge-settings') {
    settings().then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'ai-register') {
    registrarAiTab(sender, msg.provider).then((info) => {
      sendResponse(info
        ? { ok: true, tab: info }
        : { ok: false, error: 'registro precisa vir de uma aba de IA' });
    }, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'ai-list') {
    listarAiTabs().then((tabs) => sendResponse({ ok: true, tabs }), (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'ai-set-role') {
    if (!origemAdminValida(sender)) {
      sendResponse({ ok: false, error: 'papel das IAs so pode ser alterado pelo popup' });
      return false;
    }
    definirPapel(Number(msg.tabId), msg.role).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (msg.type === 'ai-send') {
    if (!sender || !sender.tab || sender.tab.id == null) {
      sendResponse({ ok: false, error: 'handoff precisa vir de uma aba de IA' });
      return false;
    }
    registrarAiTab(sender, msg.provider);
    enviarParaAi(Number(msg.tabId), msg.text, {
      ...(msg.meta || {}),
      fromTabId: sender.tab.id,
      fromProvider: msg.provider || 'unknown',
    }).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});
