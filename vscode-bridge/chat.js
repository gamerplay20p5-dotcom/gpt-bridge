const vscode = acquireVsCodeApi();

const $ = (selector) => document.querySelector(selector);
const messages = $('#messages');
const input = $('#prompt');
const send = $('#send');
const clear = $('#clear');
const provider = $('#provider');
const statusDot = $('#statusDot');
const statusText = $('#statusText');
const contextChip = $('#contextChip');
const fileChip = $('#fileChip');
let busy = false;
let useContext = true;
let currentFile = null;
let history = [];

try {
  const saved = vscode.getState();
  if (saved && Array.isArray(saved.history)) history = saved.history;
  if (saved && typeof saved.provider === 'string') provider.value = saved.provider;
  if (saved && typeof saved.useContext === 'boolean') useContext = saved.useContext;
} catch {}

function saveState() {
  vscode.setState({ history: history.slice(-80), provider: provider.value, useContext });
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderText(text) {
  const safe = escapeHtml(text);
  return safe.replace(/```([\w.+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    return '<pre><code data-lang="' + escapeHtml(lang) + '">' + code + '</code></pre>';
  });
}

function timeLabel(value) {
  const date = new Date(value || Date.now());
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function emptyState() {
  if (history.length) return '';
  return '<div class="empty"><div class="empty-inner"><div class="empty-logo">GB</div><h2>GPT Bridge</h2><p>Converse com o ChatGPT do navegador sem sair do VS Code. O bridge pode usar o arquivo ativo, diagnosticos, tarefas e comandos permitidos do editor.</p></div></div>';
}

function render() {
  if (!history.length) {
    messages.innerHTML = emptyState();
    return;
  }
  messages.innerHTML = history.map((item) => {
    const role = item.role === 'user' ? 'user' : item.role === 'error' ? 'error' : 'assistant';
    const name = role === 'user' ? 'Voce' : role === 'error' ? 'GPT Bridge' : 'ChatGPT';
    const avatar = role === 'user' ? 'U' : role === 'error' ? '!' : 'AI';
    const body = item.pending
      ? '<span class="typing"><i></i><i></i><i></i></span>'
      : renderText(item.text || '');
    return '<div class="message ' + role + '"><div class="message-head"><div class="avatar">' + avatar + '</div><span class="name">' + name + '</span><span class="time">' + timeLabel(item.at) + '</span></div><div class="bubble">' + body + '</div></div>';
  }).join('');
  messages.scrollTop = messages.scrollHeight;
}

function setBusy(value) {
  busy = !!value;
  send.disabled = busy || !input.value.trim();
  input.disabled = busy;
  statusDot.className = 'dot ' + (busy ? 'busy' : 'online');
  statusText.textContent = busy ? 'Pensando...' : 'Conectado';
}

function resizeInput() {
  input.style.height = 'auto';
  input.style.height = Math.min(Math.max(input.scrollHeight, 64), 210) + 'px';
  send.disabled = busy || !input.value.trim();
}

function submit() {
  const text = input.value.trim();
  if (!text || busy) return;
  history.push({ role: 'user', text, at: Date.now() });
  history.push({ role: 'assistant', text: '', at: Date.now(), pending: true });
  saveState();
  render();
  setBusy(true);
  input.value = '';
  resizeInput();
  vscode.postMessage({
    type: 'send',
    text,
    provider: provider.value,
    useContext,
    currentFile,
  });
}

send.addEventListener('click', submit);
clear.addEventListener('click', () => {
  // Conversa nova tambem no historico da API (data/conversations no servidor).
  vscode.postMessage({ type: 'reset-conversation' });
  history = [];
  saveState();
  render();
  input.focus();
});
input.addEventListener('input', resizeInput);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submit();
  }
});

provider.addEventListener('change', () => {
  saveState();
  vscode.postMessage({ type: 'provider', provider: provider.value });
});

contextChip.addEventListener('click', () => {
  useContext = !useContext;
  contextChip.classList.toggle('active', useContext);
  saveState();
});

fileChip.addEventListener('click', () => vscode.postMessage({ type: 'refresh-context' }));

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((item) => item.classList.remove('active'));
    tab.classList.add('active');
    vscode.postMessage({ type: 'tab', tab: tab.dataset.tab });
  });
}

window.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'status') {
    statusDot.className = 'dot ' + (msg.ok ? 'online' : 'error');
    statusText.textContent = msg.text || (msg.ok ? 'Conectado' : 'Offline');
    return;
  }
  if (msg.type === 'context') {
    currentFile = msg.file || null;
    fileChip.querySelector('span').textContent = currentFile && currentFile.name ? currentFile.name : 'Arquivo ativo';
    fileChip.title = currentFile && currentFile.path ? currentFile.path : 'Usar arquivo ativo';
    return;
  }
  if (msg.type === 'response' || msg.type === 'error') {
    const pending = [...history].reverse().find((item) => item.pending);
    if (pending) {
      pending.pending = false;
      pending.role = msg.type === 'error' ? 'error' : 'assistant';
      pending.text = msg.text || (msg.type === 'error' ? 'Falha desconhecida.' : '');
      pending.at = Date.now();
    } else {
      history.push({ role: msg.type === 'error' ? 'error' : 'assistant', text: msg.text || '', at: Date.now() });
    }
    setBusy(false);
    saveState();
    render();
    input.focus();
    return;
  }
  if (msg.type === 'clear') {
    history = [];
    saveState();
    render();
  }
});

contextChip.classList.toggle('active', useContext);
render();
resizeInput();
vscode.postMessage({ type: 'ready' });
