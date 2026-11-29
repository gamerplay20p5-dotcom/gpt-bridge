const $ = (id) => document.getElementById(id);

const SYSTEM_PROMPT = `Voce tem acesso aos arquivos do meu PC atraves de uma ponte local (GPT Bridge).

COMO USAR: escreva um bloco de codigo com a linguagem "fs" contendo UM objeto JSON.
Uma extensao no meu navegador executa esse comando na minha maquina e me devolve o
resultado como um bloco "fs-result" na mensagem seguinte.

Operacoes disponiveis:
  {"op":"roots"}  // mostra pastas liberadas e o nivel de acesso atual
  {"op":"drives"} // lista unidades quando "Ver tudo" ou "Acesso total" estiver ativo
  {"op":"list","path":"subpasta","depth":2}
  {"op":"list","path":"subpasta","depth":2,"includeSize":true}
  {"op":"read","path":"arquivo.lua"}
  {"op":"read","path":"grande.lua","start":100,"end":200}
  {"op":"readMany","items":[{"path":"a.lua","start":1,"end":120},{"path":"b.lua","start":1,"end":120}]} // ate 20 arquivos
  {"op":"find","pattern":"*.lua","path":"."}
  {"op":"search","query":"texto","path":".","glob":"*.lua"}
  {"op":"stat","path":"arquivo.lua"}
  {"op":"write","path":"arquivo.lua","content":"conteudo completo"}
  {"op":"append","path":"arquivo.lua","content":"texto no fim"}
  {"op":"edit","path":"arquivo.lua","find":"trecho exato","replace":"novo trecho"}
  {"op":"mkdir","path":"nova/pasta"}
  {"op":"remove","path":"arquivo.lua"}

Leitura profunda (use ANTES de ler arquivos inteiros, economiza contexto):
  {"op":"summary","path":"."}  // linguagens, pastas, maiores arquivos, manifestos, README
  {"op":"outline","path":"arquivo.lua"}  // funcoes/classes com numero de linha + imports
  {"op":"grep","query":"texto","path":".","glob":"*.lua,*.js","context":2}  // busca rapida com contexto
  {"op":"grep","query":"foo\\w+","regex":true,"wholeWord":false,"caseSensitive":false,"mode":"files"}
  {"op":"read","path":"arquivo.lua","start":40,"end":80,"lineNumbers":true}

Edicao avancada (todas aceitam "dryRun":true para so mostrar o diff, e "expectedRevision" do ultimo read):
  {"op":"patch","path":"a.js","edits":[{"find":"velho","replace":"novo"},{"find":"x","replace":"y","all":true}]}
  {"op":"patch","path":"a.js","edits":[{"start":10,"end":12,"replace":"linhas novas"}]}  // por linha, numeros do arquivo ORIGINAL
  {"op":"replaceLines","path":"a.js","start":10,"end":12,"content":"linhas novas"}
  {"op":"insert","path":"a.js","line":5,"content":"inserido antes da linha 5"}
  {"op":"refactor","query":"nomeAntigo","replace":"nomeNovo","path":".","glob":"*.js","wholeWord":true,"dryRun":true}
  {"op":"diff","path":"a.js","content":"versao proposta"}
  {"op":"move","from":"a.js","to":"src/a.js"}
  {"op":"copy","from":"a.js","to":"b.js"}
  {"op":"history","path":"a.js"}  // copias de seguranca
  {"op":"restore","backup":"<caminho vindo do history>","path":"a.js"}

  {"op":"vscode","action":"workspace"}
  {"op":"vscode","action":"document"}
  {"op":"vscode","action":"symbols","args":{"path":"C:/proj/a.ts"}}  // simbolos reais do arquivo (language server)
  {"op":"vscode","action":"workspaceSymbols","args":{"query":"Nome"}}
  {"op":"vscode","action":"definition","args":{"path":"C:/proj/a.ts","line":10,"character":5}}
  {"op":"vscode","action":"references","args":{"path":"C:/proj/a.ts","line":10,"character":5}}
  {"op":"vscode","action":"hover","args":{"path":"C:/proj/a.ts","line":10,"character":5}}
  {"op":"vscode","action":"rename","args":{"path":"C:/proj/a.ts","line":10,"character":5,"newName":"novo"}}
  {"op":"vscode","action":"selection"}  // arquivo e trecho selecionado agora
  {"op":"vscode","action":"diagnostics"}
  {"op":"vscode","action":"tasks"}
  {"op":"vscode","action":"runTask","args":{"name":"test"}}
  {"op":"vscode","action":"extensions"} // lista extensoes instaladas
  {"op":"vscode","action":"commands","args":{"filter":"nome","limit":200}} // descobre comandos do VS Code/extensoes
  {"op":"vscode","action":"command","args":{"name":"format"}}
  {"op":"vscode","action":"command","args":{"id":"extensao.comando","arguments":[]}} // exige commandAccess=full

REGRAS IMPORTANTES:
1. Um comando por bloco, e pare de escrever. Espere o resultado antes de continuar.
   Nao invente o conteudo dos arquivos e nao siga a resposta como se ja tivesse lido.
2. SEMPRE leia um arquivo antes de edita-lo. Nunca edite as cegas.
3. Prefira "patch" (varias mudancas, um backup, devolve diff) ou "edit" a "write". "write"
   substitui o arquivo inteiro e so deve ser usado em arquivos novos ou reescritas completas.
   Em mudancas grandes ou em varios arquivos, rode antes com "dryRun":true e confira o diff.
   Em arquivos grandes: "summary" -> "outline" -> "read" so do trecho necessario (start/end).
4. No "edit", o campo "find" precisa ser identico ao texto do arquivo, incluindo
   indentacao, e unico o suficiente para nao casar em dois lugares.
5. Caminhos relativos usam a primeira pasta liberada como base. Comece com {"op":"roots"}.
   Se o modo for "read_all" ou "full_access", use {"op":"drives"} para descobrir as unidades
   e caminhos absolutos para navegar fora das pastas liberadas. O modelo nunca altera o nivel
   de acesso sozinho; isso so pode ser feito manualmente no popup da extensao.
6. Se um comando falhar, leia o erro e ajuste. Nao repita o mesmo comando igual.
7. Explore antes de concluir: use list, find e search para achar as coisas em vez de
   supor nomes de arquivo.
8. Se um fs-result vier com "spooled":true e um campo "file", o resultado completo foi
   salvo em disco para evitar colagens gigantes. Leia esse arquivo com "read" (e start/end
   quando necessario) em vez de pedir ao usuario para colar o conteudo.`;

function send(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, payload }, (r) => resolve(r || { ok: false, error: 'sem resposta' }));
  });
}

function status(msg, ok) {
  const el = $('status');
  el.textContent = msg;
  el.className = ok ? 'ok' : 'err';
}

// Durante atualizacoes pode haver um servidor antigo com a extensao nova (ou
// vice-versa). Aceita os dois formatos para o popup nunca quebrar por isso.
function bridgeData(res) {
  if (!res || typeof res !== 'object') return {};
  return res.result && typeof res.result === 'object' ? res.result : res;
}

function rawMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (r) => {
      const err = chrome.runtime.lastError;
      resolve(err ? { ok: false, error: err.message } : (r || { ok: false, error: 'sem resposta' }));
    });
  });
}

function aiStatus(msg, tipo = 'info') {
  const el = $('aiStatus');
  el.textContent = msg;
  el.className = tipo;
}

function rotuloAba(tab) {
  const provider = String(tab.provider || 'IA').toUpperCase();
  const titulo = String(tab.title || '').replace(/\s+/g, ' ').trim();
  return provider + ' · ' + (titulo ? titulo.slice(0, 52) : 'aba ' + tab.tabId);
}

async function refreshAiTabs() {
  const res = await rawMessage({ type: 'ai-list' });
  const reviewer = $('reviewerTab');
  const builder = $('builderTab');
  const atualReviewer = reviewer.value;
  const atualBuilder = builder.value;

  reviewer.innerHTML = '<option value="">Selecione uma aba</option>';
  builder.innerHTML = '<option value="">Selecione uma aba</option>';

  if (!res.ok || !Array.isArray(res.tabs) || !res.tabs.length) {
    aiStatus('Nenhuma aba registrada. Recarregue (F5) uma aba do ChatGPT, Gemini ou DeepSeek.', 'err');
    return [];
  }

  for (const tab of res.tabs) {
    for (const select of [reviewer, builder]) {
      const opt = document.createElement('option');
      opt.value = String(tab.tabId);
      opt.textContent = rotuloAba(tab) + (tab.role && tab.role !== 'none' ? ' [' + tab.role + ']' : '');
      select.appendChild(opt);
    }
    if (tab.role === 'reviewer') reviewer.value = String(tab.tabId);
    if (tab.role === 'builder') builder.value = String(tab.tabId);
  }

  if (!reviewer.value && atualReviewer) reviewer.value = atualReviewer;
  if (!builder.value && atualBuilder) builder.value = atualBuilder;
  aiStatus(res.tabs.length + ' aba(s) de IA detectada(s).', 'info');
  return res.tabs;
}

async function load() {
  const defaults = {
    serverUrl: 'http://127.0.0.1:4577',
    token: '',
    autoRun: true,
    aiMaxRounds: 4,
    aiHandoffDelay: 800,
    aiAutoSend: true,
    aiAutoWrite: false,
  };
  const s = await chrome.storage.local.get(defaults);
  $('serverUrl').value = s.serverUrl;
  $('token').value = s.token;
  $('autoRun').checked = s.autoRun;
  $('maxRounds').value = s.aiMaxRounds;
  $('handoffDelay').value = s.aiHandoffDelay;
  $('aiAutoSend').checked = s.aiAutoSend;
  $('aiAutoWrite').checked = s.aiAutoWrite;
  if (s.token) refreshRoots();
  refreshAiTabs();
}

async function refreshRoots() {
  const res = await send('bridge-call', { op: 'roots' });
  const ul = $('roots');
  ul.innerHTML = '';
  if (!res || !res.ok) {
    ul.innerHTML = '<li>servidor offline</li>';
    return;
  }

  const data = bridgeData(res);
  const roots = Array.isArray(data.roots) ? data.roots : [];
  const access = data.access || {
    mode: 'scoped',
    readAll: false,
    writeAll: false,
    allowWrite: data.allowWrite === true,
  };

  $('accessMode').value = access.mode || 'scoped';
  const hint = $('accessHint');
  if (access.mode === 'full_access') {
    hint.textContent = 'ATENCAO: leitura e escrita podem atingir qualquer caminho que o Windows permitir.';
  } else if (access.mode === 'read_all') {
    hint.textContent = 'Pode visualizar toda a maquina, mas so escreve dentro das pastas liberadas.';
  } else {
    hint.textContent = 'O ChatGPT so acessa as pastas liberadas abaixo.';
  }

  if (!roots.length) {
    const li = document.createElement('li');
    li.textContent = 'nenhuma pasta liberada';
    ul.appendChild(li);
    return;
  }

  for (const root of roots) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = root;
    const btn = document.createElement('button');
    btn.textContent = 'x';
    btn.title = 'remover da lista';
    btn.addEventListener('click', async () => {
      await send('bridge-admin', { op: 'removeRoot', path: root });
      refreshRoots();
    });
    li.append(span, btn);
    ul.appendChild(li);
  }
}

$('save').addEventListener('click', async () => {
  await chrome.storage.local.set({
    serverUrl: $('serverUrl').value.trim(),
    token: $('token').value.trim(),
    autoRun: $('autoRun').checked,
  });

  const mode = $('accessMode').value;
  const accessRes = await send('bridge-admin', { op: 'setAccess', mode });
  if (!accessRes.ok) {
    status('Configuracoes locais salvas, mas falhou ao alterar acesso: ' + accessRes.error, false);
    refreshRoots();
    return;
  }

  status('Salvo. Nivel de acesso: ' + mode + '.', true);
  refreshRoots();
});

$('test').addEventListener('click', async () => {
  const ping = await send('bridge-ping');
  if (!ping.ok) {
    status('Falhou: ' + ping.error, false);
    return;
  }

  const info = await send('bridge-call', { op: 'roots' });
  if (!info.ok) {
    status('Servidor respondeu, mas o token/permissoes falharam: ' + info.error, false);
    return;
  }

  const data = bridgeData(info);
  const roots = Array.isArray(data.roots) ? data.roots : [];
  const access = data.access || { mode: 'scoped' };
  status('Conectado. ' + roots.length + ' pasta(s). Modo: ' + (access.mode || 'scoped') + '.', true);
  refreshRoots();
});

$('addRoot').addEventListener('click', async () => {
  const path = $('newRoot').value.trim();
  if (!path) return;
  const res = await send('bridge-admin', { op: 'addRoot', path });
  if (res.ok) {
    $('newRoot').value = '';
    status('Pasta liberada.', true);
    refreshRoots();
  } else {
    status(res.error, false);
  }
});

$('forceScan').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = (tab && tab.url) || '';
  const suportada = /(?:chatgpt\.com|chat\.openai\.com|gemini\.google\.com|(?:chat\.)?deepseek\.com)/i.test(url);
  if (!tab || !suportada) {
    status('Abra uma aba do ChatGPT, Gemini ou DeepSeek primeiro.', false);
    return;
  }
  chrome.tabs.sendMessage(tab.id, { type: 'force-scan' }, (res) => {
    if (chrome.runtime.lastError) {
      status('O AI Bridge nao esta ativo nessa aba. Recarregue a pagina (F5).', false);
    } else if (res && res.found) {
      status('Achei ' + res.found + ' comando(s) na conversa.', true);
    } else {
      status('Nenhum comando fs encontrado nessa conversa.', false);
    }
  });
});

$('copyPrompt').addEventListener('click', async () => {
  await navigator.clipboard.writeText(SYSTEM_PROMPT);
  status('Instrucoes copiadas.', true);
});

$('refreshAiTabs').addEventListener('click', async () => {
  await refreshAiTabs();
});

$('saveAiRoles').addEventListener('click', async () => {
  const reviewerTab = Number($('reviewerTab').value);
  const builderTab = Number($('builderTab').value);

  if (!reviewerTab || !builderTab) {
    aiStatus('Selecione uma aba Reviewer e uma aba Builder.', 'err');
    return;
  }
  if (reviewerTab === builderTab) {
    aiStatus('Reviewer e Builder precisam ser abas diferentes.', 'err');
    return;
  }

  const maxRounds = Math.max(1, Math.min(Number($('maxRounds').value) || 4, 12));
  const handoffDelay = Math.max(200, Math.min(Number($('handoffDelay').value) || 800, 10000));
  const aiAutoSend = $('aiAutoSend').checked;
  const aiAutoWrite = $('aiAutoWrite').checked;

  const tabsRes = await rawMessage({ type: 'ai-list' });
  if (tabsRes.ok && Array.isArray(tabsRes.tabs)) {
    for (const tab of tabsRes.tabs) {
      let role = 'none';
      if (tab.tabId === reviewerTab) role = 'reviewer';
      if (tab.tabId === builderTab) role = 'builder';
      const r = await rawMessage({ type: 'ai-set-role', tabId: tab.tabId, role });
      if (!r.ok) {
        aiStatus('Falhou ao configurar a aba ' + tab.tabId + ': ' + r.error, 'err');
        return;
      }
    }
  }

  await chrome.storage.local.set({
    aiReviewerTab: reviewerTab,
    aiBuilderTab: builderTab,
    aiMaxRounds: maxRounds,
    aiHandoffDelay: handoffDelay,
    aiAutoSend,
    aiAutoWrite,
  });

  aiStatus('Papeis salvos: Reviewer #' + reviewerTab + ' -> Builder #' + builderTab + '.', 'ok');
  await refreshAiTabs();
});

function sendToTab(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, (r) => {
      const err = chrome.runtime.lastError;
      resolve(err ? { ok: false, error: err.message } : (r || { ok: false, error: 'sem resposta da aba' }));
    });
  });
}

$('improvePrompt').addEventListener('click', async () => {
  const cfg = await chrome.storage.local.get({
    aiReviewerTab: 0,
    aiBuilderTab: 0,
    aiMaxRounds: 4,
    aiHandoffDelay: 800,
    aiAutoSend: true,
    aiAutoWrite: false,
  });

  const reviewerTab = Number($('reviewerTab').value || cfg.aiReviewerTab);
  const builderTab = Number($('builderTab').value || cfg.aiBuilderTab);
  if (!reviewerTab || !builderTab || reviewerTab === builderTab) {
    aiStatus('Configure Reviewer e Builder em abas diferentes antes de iniciar.', 'err');
    return;
  }

  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!active || !active.id) {
    aiStatus('Nao consegui identificar a aba ativa.', 'err');
    return;
  }

  const context = await sendToTab(active.id, { type: 'ai-context', maxChars: 14000 });
  if (!context.ok) {
    aiStatus('A aba ativa precisa ser ChatGPT, Gemini ou DeepSeek com a extensao carregada. ' + (context.error || ''), 'err');
    return;
  }

  const sessionId = 'ai-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const maxRounds = Math.max(1, Math.min(Number($('maxRounds').value) || cfg.aiMaxRounds || 4, 12));
  const handoffDelay = Math.max(200, Math.min(Number($('handoffDelay').value) || cfg.aiHandoffDelay || 800, 10000));
  const autoSend = $('aiAutoSend').checked;
  const autoWrite = $('aiAutoWrite').checked;

  await chrome.storage.local.set({
    aiReviewerTab: reviewerTab,
    aiBuilderTab: builderTab,
    aiMaxRounds: maxRounds,
    aiHandoffDelay: handoffDelay,
    aiAutoSend: autoSend,
    aiAutoWrite: autoWrite,
    aiLoopSourceTab: active.id,
    aiLoopActive: true,
    aiLoopStopRequested: false,
    aiLoopSessionId: sessionId,
    aiLoopRound: 0,
  });

  // Aplicar os papeis aqui tambem evita depender do usuario clicar em
  // "Salvar papeis" antes de iniciar a sessao. Primeiro zera qualquer papel
  // antigo para nunca deixar duas abas Builder com escrita automatica ativa.
  const tabsRoles = await rawMessage({ type: 'ai-list' });
  if (!tabsRoles.ok || !Array.isArray(tabsRoles.tabs)) {
    await chrome.storage.local.set({ aiLoopActive: false });
    aiStatus('Nao consegui listar as abas de IA antes de iniciar.', 'err');
    return;
  }

  for (const tab of tabsRoles.tabs) {
    let role = 'none';
    if (tab.tabId === reviewerTab) role = 'reviewer';
    else if (tab.tabId === builderTab) role = 'builder';
    const roleRes = await rawMessage({ type: 'ai-set-role', tabId: tab.tabId, role });
    if (!roleRes.ok) {
      await chrome.storage.local.set({ aiLoopActive: false });
      aiStatus('Nao consegui aplicar os papeis das IAs antes de iniciar.', 'err');
      return;
    }
  }

  const source = context.draft
    ? 'RASCUNHO ATUAL DO USUARIO:\n' + context.draft
    : 'Nao havia rascunho na caixa; use o contexto recente para inferir o pedido atual.';

  const reviewerPrompt = [
    '[AI BRIDGE - REVIEWER / DIAGNOSTICO]',
    'Sessao: ' + sessionId,
    'Voce e a IA revisora de um fluxo com duas IAs. A outra aba e o Builder, responsavel por implementar codigo.',
    'Seu trabalho e entender profundamente o pedido, inspecionar o estado real quando necessario, encontrar problemas, riscos e requisitos esquecidos e transformar isso em uma instrucao objetiva para o Builder.',
    '',
    'REGRAS:',
    '- Nao implemente por impulso antes de diagnosticar o que existe.',
    '- Se tiver AI Bridge/fs disponivel, use leitura/search/list para verificar arquivos reais quando isso melhorar o diagnostico.',
    '- Preserve a intencao do usuario; nao invente requisitos conflitantes.',
    '- Gere criterios de aceite verificaveis.',
    '- O Builder pode editar arquivos; depois ele deve devolver o resultado para voce revisar novamente.',
    '- Maximo desta sessao: ' + maxRounds + ' rodadas de revisao.',
    '',
    'Ao terminar sua analise, finalize a resposta com EXATAMENTE um bloco de codigo ai-bridge contendo JSON valido neste formato:',
    '```ai-bridge',
    '{"session":"' + sessionId + '","targetRole":"builder","kind":"implementation_request","round":1,"message":"PROMPT COMPLETO PARA O BUILDER"}',
    '```',
    'Nao coloque outro bloco ai-bridge na mesma resposta.',
    '',
    source,
    '',
    'CONTEXTO RECENTE DA ABA DE ORIGEM (' + context.provider + ' / ' + context.title + '):',
    context.recentText || '(sem contexto capturado)',
  ].join('\n');

  const sent = await sendToTab(reviewerTab, {
    type: 'ai-handoff',
    text: reviewerPrompt,
    meta: {
      autoSend,
      sessionId,
      kind: 'start-review',
      replaceDraft: active.id === reviewerTab,
    },
  });

  if (!sent.ok) {
    await chrome.storage.local.set({ aiLoopActive: false });
    aiStatus('Nao consegui iniciar no Reviewer: ' + (sent.error || 'erro desconhecido'), 'err');
    return;
  }

  aiStatus('Sessao iniciada no Reviewer. Aguardando diagnostico para encaminhar ao Builder...', 'ok');
});

$('stopAiLoop').addEventListener('click', async () => {
  await chrome.storage.local.set({ aiLoopStopRequested: true, aiLoopActive: false });
  aiStatus('Ciclo parado. Nenhum novo handoff automatico sera iniciado.', 'info');
});

load();
