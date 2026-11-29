/**
 * Content script: acha os comandos que o ChatGPT escreve, executa via servidor
 * local e devolve o resultado para a conversa.
 *
 * Duas decisoes de projeto que vale entender antes de mexer aqui:
 *
 * 1. A interface NAO e injetada dentro da mensagem. O ChatGPT e React: a cada
 *    re-render ele reconstroi a arvore da mensagem e joga fora qualquer no que
 *    nao seja dele. Por isso tudo vive num painel fixo pendurado no
 *    documentElement, fora do alcance do React.
 *
 * 2. Nada de marcar o DOM com atributos para lembrar o que ja foi executado,
 *    pelo mesmo motivo: o React apaga. A memoria e um Map em memoria, com
 *    chave derivada do proprio texto do comando.
 */
(() => {
  'use strict';

  // Evita observers, timers e listeners duplicados caso o service worker precise
  // reinjetar o bridge em uma aba que perdeu o content script.
  if (globalThis.__AI_BRIDGE_CONTENT_ACTIVE__) return;
  globalThis.__AI_BRIDGE_CONTENT_ACTIVE__ = true;

  const DEFAULTS = {
    serverUrl: 'http://127.0.0.1:4577',
    token: '',
    autoRun: true,
    aiAutoWrite: false,
    aiLoopActive: false,
  };
  const MAX_AUTO_CHAIN = 25;
  /**
   * Colagem muito grande no ChatGPT vira anexo de arquivo em vez de texto na
  * mensagem, e ai o fluxo quebra. 50k caracteres ainda evita respostas enormes.
   * Quando corta, o proprio recado ensina o modelo a paginar com start/end.
   */
  const MAX_RESULT_CHARS = 500000;

  const KNOWN_OPS = new Set([
    'roots', 'drives', 'list', 'read', 'readMany', 'write', 'append', 'edit',
    'mkdir', 'remove', 'search', 'find', 'stat',
    'outline', 'summary', 'grep', 'diff', 'history',
    'patch', 'replaceLines', 'insert', 'refactor', 'move', 'copy', 'restore', 'prune',
    'vscode',
    'robloxMcpStatus', 'robloxMcpTools', 'robloxMcpCall',
  ]);
  // robloxMcpCall pode editar scripts/instancias no DataModel do Studio.
  // Tratamos qualquer chamada MCP como consequencial para manter as mesmas
  // garantias de escrita do bridge; em full_access ela segue automatica.
  // refactor/restore/patch... sempre alteram disco. (refactor com dryRun tambem pede clique: e conservador.)
  const WRITE_OPS_SET = new Set([
    'write', 'append', 'edit', 'mkdir', 'remove', 'vscode', 'robloxMcpCall',
    'patch', 'replaceLines', 'insert', 'refactor', 'move', 'copy', 'restore', 'prune',
  ]);
  // Operacoes com dryRun:true so mostram o diff e nao tocam no disco: rodam sozinhas.
  // refactor e dryRun por padrao no servidor, mas aqui so conta o dryRun explicito.
  const DRY_RUN_OPS = new Set(['patch', 'replaceLines', 'insert', 'refactor', 'restore']);
  const WRITE_OPS = {
    has(cmd) {
      const op = typeof cmd === 'string' ? cmd : cmd && cmd.op;
      if (cmd && typeof cmd === 'object' && DRY_RUN_OPS.has(op) && cmd.dryRun === true) return false;
      return WRITE_OPS_SET.has(op);
    },
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log('%c[GPT Bridge]', 'color:#0a7;font-weight:bold', ...a);

  /** chave do comando -> { commands, row, state } */
  const conhecidos = new Map();
  let autoChain = 0;
  let busy = false;
  let baselinePronto = false;

  // ======================================================================
  // Contexto da extensao
  // ======================================================================

  /**
   * Unico teste confiavel de "a extensao ainda existe". Se a extensao for
   * recarregada em chrome://extensions, este script fica orfao e chrome.runtime.id
   * vira undefined. Erro de mensageria NAO e sinal disso: o service worker do
   * MV3 dorme sozinho e responde "Receiving end does not exist" ate acordar.
   */
  function contextoVivo() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function enviar(msg) {
    return new Promise((resolve) => {
      if (!contextoVivo()) {
        return resolve({ ok: false, error: 'extensao recarregada', orfao: true });
      }
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          const err = chrome.runtime.lastError;
          if (err) {
            const m = err.message || '';
            // Service worker dormindo: temporario, vale repetir.
            const temporario = /Receiving end does not exist|message port closed|Could not establish/i.test(m);
            resolve({ ok: false, error: m, temporario, orfao: !contextoVivo() });
          } else {
            resolve(r || { ok: false, error: 'resposta vazia' });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: e.message, orfao: !contextoVivo() });
      }
    });
  }

  /** Repete enquanto o erro for de service worker dormindo. */
  async function enviarComRetry(msg, tentativas = 4) {
    let ultimo = null;
    for (let i = 1; i <= tentativas; i++) {
      ultimo = await enviar(msg);
      if (!ultimo || !ultimo.temporario) return ultimo;
      await sleep(200 * i);
    }
    return ultimo;
  }

  const bridgeCall = (payload) => enviarComRetry({ type: 'bridge-call', payload });

  /**
   * Configuracao vem direto do chrome.storage, sem passar pelo service worker.
   * Um round-trip a menos e um motivo a menos para a varredura falhar.
   */
  async function config() {
    if (!contextoVivo()) return { ...DEFAULTS };
    try {
      return { ...DEFAULTS, ...(await chrome.storage.local.get(DEFAULTS)) };
    } catch {
      return { ...DEFAULTS };
    }
  }

  // ======================================================================
  // Painel, pendurado fora da arvore do React
  // ======================================================================

  let painel, lista, contador, bolinha;

  function montarPainel() {
    if (painel && document.documentElement.contains(painel)) return;

    painel = document.createElement('div');
    painel.className = 'bridge-panel';

    const cabecalho = document.createElement('div');
    cabecalho.className = 'bridge-head';

    const titulo = document.createElement('span');
    titulo.className = 'bridge-title';
    titulo.textContent = 'AI Bridge · ' + PROVIDER_LABEL;

    contador = document.createElement('span');
    contador.className = 'bridge-count';

    const reexaminar = document.createElement('button');
    reexaminar.className = 'bridge-mini';
    reexaminar.textContent = 'reexaminar';
    reexaminar.title = 'procurar comandos na conversa de novo';
    reexaminar.addEventListener('click', () => varrer({ manual: true }));

    const esconder = document.createElement('button');
    esconder.className = 'bridge-mini';
    esconder.textContent = '_';
    esconder.title = 'recolher';
    esconder.addEventListener('click', () => painel.classList.toggle('bridge-collapsed'));

    cabecalho.append(titulo, contador, reexaminar, esconder);

    lista = document.createElement('div');
    lista.className = 'bridge-list';

    bolinha = document.createElement('div');
    bolinha.className = 'bridge-conn';

    painel.append(cabecalho, lista, bolinha);
    document.documentElement.appendChild(painel);
  }

  function estadoConexao(texto, tipo) {
    montarPainel();
    bolinha.textContent = texto;
    bolinha.className = 'bridge-conn ' + (tipo || '');
  }

  function atualizarContador() {
    if (!contador) return;
    const total = conhecidos.size;
    const feitos = [...conhecidos.values()].filter((r) => r.state === 'ok').length;
    contador.textContent = total ? `${feitos}/${total}` : 'nenhum comando';
  }

  function rotulo(commands) {
    return commands
      .map((c) => c.op + (c.path || c.query || c.pattern ? ' ' + (c.path || c.query || c.pattern) : ''))
      .join(' + ');
  }

  function criarLinha(chave, commands) {
    montarPainel();

    const row = document.createElement('div');
    row.className = 'bridge-item';

    const texto = document.createElement('div');
    texto.className = 'bridge-item-label';
    const escreve = commands.some((c) => WRITE_OPS.has(c));
    if (escreve) texto.classList.add('bridge-write');
    texto.textContent = (escreve ? '✎ ' : '') + rotulo(commands);
    texto.title = JSON.stringify(commands, null, 1);

    const acoes = document.createElement('div');
    acoes.className = 'bridge-actions';

    const botao = document.createElement('button');
    botao.className = 'bridge-btn';
    botao.textContent = 'Executar';

    const mostrar = document.createElement('button');
    mostrar.className = 'bridge-btn bridge-btn-secondary';
    mostrar.textContent = 'Mostrar no campo';
    mostrar.title = 'colocar o ultimo resultado no composer sem enviar';
    mostrar.disabled = true;

    const estado = document.createElement('span');
    estado.className = 'bridge-status';

    acoes.append(botao, mostrar, estado);
    row.append(texto, acoes);
    lista.prepend(row); // mais recente em cima

    const registro = {
      commands, row, botao, mostrar, estado,
      state: 'novo', resultadoTexto: '',
    };
    botao.addEventListener('click', () => {
      autoChain = 0; // clique humano zera a trava de encadeamento
      executar(registro, { enviarSozinho: true });
    });
    mostrar.addEventListener('click', () => {
      if (!registro.resultadoTexto) return;
      const exibiu = preencherComposer(registro.resultadoTexto);
      marcar(registro, registro.state === 'erro' ? 'erro' : 'ok', exibiu.ok
        ? 'resultado no campo - nao enviado'
        : 'nao consegui mostrar: ' + exibiu.motivo);
    });

    conhecidos.set(chave, registro);
    atualizarContador();
    return registro;
  }

  function marcar(registro, state, texto) {
    registro.state = state;
    registro.estado.textContent = texto || '';
    registro.estado.className = 'bridge-status'
      + (state === 'ok' ? ' bridge-ok' : '')
      + (state === 'erro' ? ' bridge-err' : '');
    atualizarContador();
  }

  // ======================================================================
  // Adapter da interface da IA (ChatGPT / Gemini / DeepSeek)
  // ======================================================================

  const hostname = location.hostname.toLowerCase();
  const PROVIDER = hostname.includes('gemini.google.com')
    ? 'gemini'
    : hostname.includes('deepseek.com')
      ? 'deepseek'
      : 'chatgpt';

  const PROVIDER_LABEL = {
    chatgpt: 'ChatGPT',
    gemini: 'Gemini',
    deepseek: 'DeepSeek',
  }[PROVIDER];

  function visivel(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
  }

  function ultimoVisivel(seletor) {
    const els = [...document.querySelectorAll(seletor)].filter(visivel);
    if (!els.length) return null;
    return els.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top)[0];
  }

  /**
   * Cada site troca classes com frequencia. Preferimos IDs/atributos conhecidos
   * e terminamos com um fallback posicional: a caixa ativa costuma ser o
   * textarea/contenteditable visivel mais embaixo na pagina.
   */
  function caixa() {
    if (PROVIDER === 'chatgpt') {
      return document.querySelector('#prompt-textarea')
        || ultimoVisivel('form div[contenteditable="true"], [data-testid*="composer" i] div[contenteditable="true"]')
        || ultimoVisivel('textarea, div[contenteditable="true"]');
    }

    if (PROVIDER === 'gemini') {
      return ultimoVisivel([
        'rich-textarea div[contenteditable="true"]',
        'div.ql-editor[contenteditable="true"]',
        '[data-test-id*="input" i] div[contenteditable="true"]',
        'textarea',
        'div[contenteditable="true"]',
      ].join(','));
    }

    if (PROVIDER === 'deepseek') {
      return ultimoVisivel([
        'textarea[placeholder*="DeepSeek" i]',
        'textarea',
        '[contenteditable="true"][role="textbox"]',
        'div[contenteditable="true"]',
      ].join(','));
    }

    return ultimoVisivel('textarea, div[contenteditable="true"]');
  }

  function botaoEnviar() {
    const especificos = PROVIDER === 'chatgpt'
      ? [
          'button[data-testid="send-button"]',
          '#composer-submit-button',
        ]
      : PROVIDER === 'gemini'
        ? [
            'button[aria-label*="Send message" i]',
            'button[aria-label*="Enviar mensagem" i]',
            'button.send-button',
          ]
        : [
            'button[aria-label*="Send" i]',
            'button[aria-label*="Enviar" i]',
            '[role="button"][aria-label*="Send" i]',
          ];

    for (const seletor of especificos) {
      const el = ultimoVisivel(seletor);
      if (el) return el;
    }

    return ultimoVisivel([
      'button[aria-label*="Send" i]',
      'button[aria-label*="Enviar" i]',
      'button[title*="Send" i]',
      'button[title*="Enviar" i]',
    ].join(','));
  }

  function gerando() {
    if (PROVIDER === 'chatgpt') {
      return !!document.querySelector('button[data-testid="stop-button"]');
    }

    return !!ultimoVisivel([
      'button[aria-label*="Stop" i]',
      'button[aria-label*="Parar" i]',
      'button[title*="Stop" i]',
      'button[title*="Parar" i]',
      '[role="button"][aria-label*="Stop" i]',
    ].join(','));
  }

  function textoDaCaixa(el) {
    return el.tagName === 'TEXTAREA' ? el.value : (el.innerText || '');
  }

  function limparCaixa(el) {
    if (!el) return false;

    if (el.tagName === 'TEXTAREA') {
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return !textoDaCaixa(el).trim();
      } catch {
        return false;
      }
    }

    try {
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete');
      el.dispatchEvent(new InputEvent('input', {
        inputType: 'deleteContentBackward', bubbles: true,
      }));
      if (!textoDaCaixa(el).trim()) return true;
    } catch {}

    try {
      el.textContent = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return !textoDaCaixa(el).trim();
    } catch {
      return false;
    }
  }

  /** Cursor no fim: sem selecao valida o ProseMirror ignora a insercao. */
  function cursorNoFim(el) {
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      el.selectionStart = el.selectionEnd = el.value.length;
      return;
    }
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
  }

  /** Confere se o texto entrou de verdade, em vez de confiar no retorno. */
  function entrou(el, texto) {
    const amostra = texto.slice(0, 24).replace(/\s+/g, ' ').trim();
    return textoDaCaixa(el).replace(/\s+/g, ' ').includes(amostra);
  }

  /**
   * Tres caminhos, do mais confiavel para o menos. A versao anterior chamava
   * execCommand e ignorava o resultado: quando o editor recusava, o texto nunca
   * chegava e o codigo seguia tentando enviar uma caixa vazia.
   */
  function colar(texto) {
    const el = caixa();
    if (!el) return { ok: false, motivo: 'nao achei a caixa de mensagem' };

    if (el.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(el, texto);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return entrou(el, texto) ? { ok: true, via: 'textarea' } : { ok: false, motivo: 'a caixa recusou' };
    }

    // 1) Evento de colar: o que o ProseMirror trata melhor, e o unico que
    //    preserva varias linhas de forma confiavel.
    try {
      cursorNoFim(el);
      const dt = new DataTransfer();
      dt.setData('text/plain', texto);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      if (entrou(el, texto)) return { ok: true, via: 'paste' };
    } catch {}

    // 2) execCommand, obsoleto mas ainda aceito em contenteditable.
    try {
      cursorNoFim(el);
      document.execCommand('insertText', false, texto);
      if (entrou(el, texto)) return { ok: true, via: 'execCommand' };
    } catch {}

    // 3) beforeinput, para editores que so escutam isso.
    try {
      cursorNoFim(el);
      el.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertText', data: texto, bubbles: true, cancelable: true,
      }));
      if (entrou(el, texto)) return { ok: true, via: 'beforeinput' };
    } catch {}

    return { ok: false, motivo: 'o editor recusou os tres metodos' };
  }

  /**
   * Preenche o composer ativo SEM enviar. Usado pelo botao "Mostrar no campo".
   * Dispara os eventos que SPAs costumam observar para sincronizar o estado
   * interno (React/Angular/etc.) e deixa o conteudo editavel pelo usuario.
   */
  function preencherComposer(texto) {
    const el = caixa();
    if (!el) return { ok: false, motivo: 'nao achei a caixa de mensagem' };

    try {
      el.focus();

      if (el.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLTextAreaElement.prototype,
          'value',
        )?.set;
        if (!setter) return { ok: false, motivo: 'setter do textarea indisponivel' };

        setter.call(el, texto);
        el.dispatchEvent(new InputEvent('input', {
          inputType: 'insertText', data: texto, bubbles: true,
        }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.blur();
        el.focus();
        el.selectionStart = el.selectionEnd = el.value.length;

        return entrou(el, texto)
          ? { ok: true, via: 'textarea' }
          : { ok: false, motivo: 'o textarea recusou o texto' };
      }

      // Contenteditable: substitui o conteudo atual sem acionar submit.
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);

      let inseriu = false;
      try {
        inseriu = document.execCommand('insertText', false, texto);
      } catch {}

      if (!inseriu || !entrou(el, texto)) {
        el.textContent = texto;
      }

      el.dispatchEvent(new InputEvent('input', {
        inputType: 'insertText', data: texto, bubbles: true,
      }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      cursorNoFim(el);

      return entrou(el, texto)
        ? { ok: true, via: inseriu ? 'contenteditable-execCommand' : 'contenteditable-textContent' }
        : { ok: false, motivo: 'o contenteditable recusou o texto' };
    } catch (e) {
      return { ok: false, motivo: e && e.message ? e.message : 'falha ao preencher composer' };
    }
  }

  async function paraAreaDeTransferencia(texto) {
    try {
      await navigator.clipboard.writeText(texto);
      return true;
    } catch {}
    try {
      const ta = document.createElement('textarea');
      ta.value = texto;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function enviarMensagem() {
    for (let i = 0; i < 50; i++) {
      const btn = botaoEnviar();
      if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        btn.click();
        return true;
      }
      await sleep(100);
    }

    // Fallback para Gemini/DeepSeek quando o site muda o seletor do botao.
    const editor = caixa();
    if (!editor) return false;
    const antes = textoDaCaixa(editor).trim();
    if (!antes) return false;

    const form = editor.closest && editor.closest('form');
    if (form && typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
        await sleep(350);
        if (gerando() || textoDaCaixa(editor).trim() !== antes) return true;
      } catch {}
    }

    try {
      editor.focus();
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      editor.dispatchEvent(new KeyboardEvent('keydown', opts));
      editor.dispatchEvent(new KeyboardEvent('keypress', opts));
      editor.dispatchEvent(new KeyboardEvent('keyup', opts));
      await sleep(350);
      return gerando() || textoDaCaixa(editor).trim() !== antes;
    } catch {
      return false;
    }
  }

  function textoResposta() {
    const seletores = PROVIDER === 'chatgpt'
      ? '[data-message-author-role="assistant"], article[data-testid^="conversation-turn"]'
      : PROVIDER === 'gemini'
        ? '.model-response-text, message-content'
        : '[data-testid*="conversation-turn" i], .ds-markdown';
    const candidatos = [...document.querySelectorAll(seletores)]
      .filter(visivel)
      .map((el) => (el.innerText || el.textContent || '').trim())
      .filter(Boolean);
    return candidatos[candidatos.length - 1] || '';
  }

  async function enviarPromptDoChat(texto) {
    if (gerando()) return { ok: false, error: PROVIDER_LABEL + ' ainda esta gerando uma resposta' };
    const editor = caixa();
    if (!editor) return { ok: false, error: 'nao achei a caixa de mensagem do ' + PROVIDER_LABEL };
    const pedido = String(texto || '').trim();
    const rascunho = textoDaCaixa(editor).trim();
    const normalizar = (valor) => valor.replace(/\s+/g, ' ');
    const pedidoNormalizado = normalizar(pedido);
    const rascunhoNormalizado = normalizar(rascunho);

    // O composer pode conservar um rascunho depois de um envio. Nao anexamos
    // o mesmo prompt novamente, pois isso chega ao navegador como texto duplicado.
    if (rascunhoNormalizado && rascunhoNormalizado !== pedidoNormalizado) {
      const duplicado = rascunhoNormalizado === pedidoNormalizado + pedidoNormalizado;
      if (!duplicado) {
        return { ok: false, error: 'a caixa do ' + PROVIDER_LABEL + ' ja contem outro texto' };
      }
      if (!limparCaixa(editor)) return { ok: false, error: 'nao consegui limpar a mensagem duplicada' };
    }
    if (!textoDaCaixa(editor).trim() && !colar(pedido).ok) {
      return { ok: false, error: 'nao consegui inserir a mensagem no ' + PROVIDER_LABEL };
    }
    const anterior = textoResposta();
    if (!await enviarMensagem()) return { ok: false, error: 'nao consegui enviar a mensagem' };

    const limite = Date.now() + 300000;
    let viuGeracao = false;
    while (Date.now() < limite) {
      await sleep(120);
      if (gerando()) {
        viuGeracao = true;
        continue;
      }
      const atual = textoResposta();
      if (atual && atual !== anterior && (viuGeracao || atual.length > 0)) return { ok: true, text: atual };
    }
    return { ok: false, error: 'timeout aguardando resposta do ' + PROVIDER_LABEL };
  }

  // ======================================================================
  // Leitura dos comandos
  // ======================================================================

  function validar(parsed) {
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (!list.length) return null;
    if (!list.every((c) => c && typeof c.op === 'string')) return null;
    // O resultado que devolvemos tambem carrega "op". Sem esta linha a extensao
    // leria a propria resposta como comando novo e ficaria em circulo.
    if (list.some((c) => 'ok' in c || 'error' in c || 'result' in c)) return null;
    if (!list.every((c) => KNOWN_OPS.has(c.op))) return null;
    return list;
  }

  /**
   * O texto renderizado nem sempre e ASCII limpo: o ChatGPT usa espaco nao
   * separavel e as vezes aspas curvas, e qualquer um dos dois derruba o
   * JSON.parse com erro que ninguem entende.
   */
  function limpar(texto) {
    return String(texto || '')
      .replace(/[\u00a0\u202f\u2007]/g, ' ')   // espacos "duros"
      .replace(/[\u200b-\u200d\ufeff]/g, '')   // largura zero
      .replace(/[\u201c\u201d]/g, '"')         // aspas curvas
      .replace(/[\u2018\u2019]/g, "'");
  }

  /**
   * O modelo escreve C:\Users\... com UMA barra boa parte das vezes, e isso e
   * JSON invalido: \U nao e escape valido. Aqui a barra solta vira barra dupla
   * sem estragar os escapes legitimos (\n, \t, \", \uXXXX).
   */
  function consertarBarras(txt) {
    return txt.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt])|\\/g, (m) => (m.length > 1 ? m : '\\\\'));
  }

  function tentarParse(bruto) {
    const limpo = limpar(bruto).trim();
    try {
      return JSON.parse(limpo);
    } catch {}
    try {
      return JSON.parse(consertarBarras(limpo));
    } catch {}
    return undefined;
  }

  function analisar(texto) {
    const t = limpar(texto).trim();
    if (!t.startsWith('{') && !t.startsWith('[')) return null;
    const parsed = tentarParse(t);
    if (parsed === undefined) return null;
    return validar(parsed);
  }

  /**
   * Recorta objetos JSON de um texto qualquer equilibrando chaves, respeitando
   * aspas e escapes.
   *
   * Uma regex nao serve aqui: ela nao atravessa chaves, entao um comando como
   * {"op":"write","content":"function f() { return 1 }"} era descartado. Como
   * quase todo arquivo de mod tem chaves no conteudo, isso quebraria toda
   * escrita de codigo.
   */
  function recortarObjetos(texto) {
    const fatias = [];
    let i = 0;
    while (i < texto.length) {
      const inicio = texto.indexOf('{', i);
      if (inicio === -1) break;

      let nivel = 0;
      let emString = false;
      let escapado = false;
      let fim = -1;

      for (let j = inicio; j < texto.length; j++) {
        const ch = texto[j];
        if (emString) {
          if (escapado) escapado = false;
          else if (ch === '\\') escapado = true;
          else if (ch === '"') emString = false;
        } else if (ch === '"') {
          emString = true;
        } else if (ch === '{') {
          nivel++;
        } else if (ch === '}') {
          nivel--;
          if (nivel === 0) { fim = j; break; }
        }
      }

      if (fim === -1) break; // chave aberta sem fechar: para por aqui
      fatias.push(texto.slice(inicio, fim + 1));
      i = fim + 1;
    }
    return fatias;
  }

  /**
   * Tira comandos de um texto qualquer. Primeiro tenta o texto inteiro como um
   * unico JSON (pega tambem o formato de array); depois recorta objeto por
   * objeto, para blocos com mais de um comando ou com prosa em volta.
   */
  function extrairDe(texto) {
    const limpo = limpar(texto);
    const inteiro = analisar(limpo);
    if (inteiro) return [inteiro];

    const encontrados = [];
    for (const fatia of recortarObjetos(limpo)) {
      if (!/"op"\s*:/.test(fatia)) continue;
      const c = analisar(fatia);
      if (c) {
        encontrados.push(c);
      } else if (/"op"\s*:\s*"(\w+)"/.test(fatia)) {
        // Parece comando e nao virou um: sem este aviso o descarte e mudo e
        // nao ha como saber por que o comando sumiu.
        log('descartei algo parecido com comando:', fatia.slice(0, 140));
      }
    }
    return encontrados;
  }

  /**
   * A chave carrega um contador de repeticao. Sem ele, o modelo repetindo um
   * comando (list -> mkdir -> list de novo, que e o fluxo normal) colidia com o
   * registro antigo, ja marcado como executado, e a ponte parava calada.
   */
  function chaveDe(commands, repeticao) {
    return JSON.stringify(commands) + '#' + repeticao;
  }

  // ======================================================================
  // Protocolo do orquestrador Reviewer <-> Builder
  // ======================================================================

  const aiHandoffsConhecidos = new Set();
  let aiBaselinePronto = false;
  let aiHandoffBusy = false;

  function extrairAiBridge(texto) {
    const encontrados = [];
    const re = /```ai-bridge\s*([\s\S]*?)```/gi;
    let m;
    while ((m = re.exec(String(texto || '')))) {
      const parsed = tentarParse(m[1]);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') continue;
      if (typeof parsed.session !== 'string') continue;
      if (typeof parsed.kind !== 'string') continue;
      if (parsed.kind !== 'complete' && typeof parsed.targetRole !== 'string') continue;
      if (parsed.kind !== 'complete' && typeof parsed.message !== 'string') continue;
      encontrados.push(parsed);
    }
    return encontrados;
  }

  function procurarAiHandoffs() {
    const encontrados = [];
    const vistos = new Set();

    const adicionar = (obj) => {
      if (!obj || Array.isArray(obj) || typeof obj !== 'object') return;
      if (typeof obj.session !== 'string' || typeof obj.kind !== 'string') return;
      if (obj.kind !== 'complete' && typeof obj.targetRole !== 'string') return;
      if (obj.kind !== 'complete' && typeof obj.message !== 'string') return;
      const chave = JSON.stringify(obj);
      if (vistos.has(chave)) return;
      vistos.add(chave);
      encontrados.push(obj);
    };

    // 1) Markdown ainda cru, quando o site preserva os fences no texto.
    const texto = document.body ? document.body.innerText || '' : '';
    for (const h of extrairAiBridge(texto)) adicionar(h);

    // 2) Depois de renderizado, ChatGPT/Gemini/DeepSeek normalmente removem os
    // backticks e deixam somente o JSON dentro de <pre>/<code>. Tenta parsear
    // esses blocos diretamente; objetos fs comuns sao ignorados porque nao tem
    // session/kind.
    for (const el of document.querySelectorAll('pre, code')) {
      if (el.querySelector('pre, code')) continue;
      const parsed = tentarParse(el.innerText || el.textContent || '');
      adicionar(parsed);
    }

    return encontrados;
  }

  function promptParaDestino(handoff, destinoRole, maxRounds) {
    const round = Math.max(1, Number(handoff.round) || 1);

    if (destinoRole === 'builder') {
      return [
        '[AI BRIDGE - BUILDER / PRODUCAO]',
        'Sessao: ' + handoff.session,
        'Rodada de implementacao: ' + round + '/' + maxRounds,
        '',
        'Voce e a IA Builder. Implemente o pedido abaixo com base no estado REAL dos arquivos.',
        'Use o protocolo fs para ler, buscar e editar. Nao invente conteudo de arquivos.',
        'Leia antes de editar, prefira edit a write e valide o resultado depois da implementacao.',
        '',
        'PEDIDO DO REVIEWER:',
        handoff.message,
        '',
        'Quando terminar a implementacao e validacao, finalize sua resposta com EXATAMENTE um bloco ai-bridge JSON:',
        '```ai-bridge',
        '{"session":"' + handoff.session + '","targetRole":"reviewer","kind":"review_request","round":' + round + ',"message":"RESUMA O QUE FOI ALTERADO, ARQUIVOS TOCADOS, VALIDACOES FEITAS E QUALQUER PONTO AINDA INCERTO"}',
        '```',
        'Nao gere outro bloco ai-bridge na mesma resposta.',
      ].join('\n');
    }

    return [
      '[AI BRIDGE - REVIEWER / VALIDACAO]',
      'Sessao: ' + handoff.session,
      'Rodada revisada: ' + round + '/' + maxRounds,
      '',
      'O Builder diz que concluiu esta rodada:',
      handoff.message,
      '',
      'Revise o estado REAL. Use fs para reler arquivos, buscar inconsistencias e verificar se os criterios foram atendidos.',
      'Nao confie apenas no resumo do Builder.',
      '',
      'Se ainda houver problemas e houver rodada disponivel, finalize com:',
      '```ai-bridge',
      '{"session":"' + handoff.session + '","targetRole":"builder","kind":"implementation_request","round":' + (round + 1) + ',"message":"CORRECOES OBJETIVAS E CRITERIOS DE ACEITE PARA A PROXIMA RODADA"}',
      '```',
      '',
      'Se estiver pronto, ou se o limite de rodadas tiver sido atingido, finalize com:',
      '```ai-bridge',
      '{"session":"' + handoff.session + '","kind":"complete","round":' + round + ',"message":"RESULTADO FINAL E EVENTUAIS LIMITACOES"}',
      '```',
      'Use somente UM bloco ai-bridge.',
    ].join('\n');
  }

  async function processarAiHandoffs() {
    if (aiHandoffBusy || gerando() || !contextoVivo()) return;
    const handoffs = procurarAiHandoffs();

    if (!aiBaselinePronto) {
      for (const h of handoffs) aiHandoffsConhecidos.add(JSON.stringify(h));
      aiBaselinePronto = true;
      return;
    }

    const cfg = await chrome.storage.local.get({
      aiLoopActive: false,
      aiLoopStopRequested: false,
      aiLoopSessionId: '',
      aiLoopRound: 0,
      aiReviewerTab: 0,
      aiBuilderTab: 0,
      aiLoopSourceTab: 0,
      aiMaxRounds: 4,
      aiHandoffDelay: 800,
      aiAutoSend: true,
    });

    if (!cfg.aiLoopActive || cfg.aiLoopStopRequested || !cfg.aiLoopSessionId) return;

    for (const handoff of handoffs) {
      const chave = JSON.stringify(handoff);
      if (aiHandoffsConhecidos.has(chave)) continue;
      aiHandoffsConhecidos.add(chave);

      if (handoff.session !== cfg.aiLoopSessionId) continue;
      const round = Math.max(1, Number(handoff.round) || 1);
      const maxRounds = Math.max(1, Math.min(Number(cfg.aiMaxRounds) || 4, 12));

      if (handoff.kind === 'complete') {
        await chrome.storage.local.set({
          aiLoopActive: false,
          aiLoopRound: round,
          aiLoopCompletedMessage: String(handoff.message || ''),
        });
        estadoConexao('ciclo IA concluido', 'bridge-ok');
        log('sessao multi-IA concluida', handoff);
        return;
      }

      const destinoRole = handoff.targetRole;
      if (!['builder', 'reviewer'].includes(destinoRole)) continue;
      if (destinoRole === papelIa) continue;
      if (destinoRole === 'builder' && round > maxRounds) {
        await chrome.storage.local.set({ aiLoopActive: false, aiLoopRound: round - 1 });
        estadoConexao('ciclo IA atingiu o limite', 'bridge-warn');
        return;
      }

      const tabId = destinoRole === 'builder'
        ? Number(cfg.aiBuilderTab)
        : Number(cfg.aiReviewerTab);
      if (!tabId) continue;

      aiHandoffBusy = true;
      try {
        await sleep(Math.max(200, Math.min(Number(cfg.aiHandoffDelay) || 800, 10000)));
        const prompt = promptParaDestino(handoff, destinoRole, maxRounds);
        const res = await enviarComRetry({
          type: 'ai-send',
          provider: PROVIDER,
          tabId,
          text: prompt,
          meta: {
            autoSend: cfg.aiAutoSend === true,
            sessionId: handoff.session,
            kind: handoff.kind,
            round,
            targetRole: destinoRole,
            replaceDraft: destinoRole === 'builder'
              && round === 1
              && Number(cfg.aiLoopSourceTab) === tabId,
          },
        });

        if (!res || !res.ok) {
          await chrome.storage.local.set({ aiLoopActive: false });
          estadoConexao('falha no handoff IA - ciclo parado', 'bridge-warn');
          log('handoff falhou; sessao desativada', res);
          return;
        }

        await chrome.storage.local.set({ aiLoopRound: round });
        estadoConexao('handoff -> ' + destinoRole, 'bridge-ok');
        log('handoff enviado para', destinoRole, 'rodada', round);
        return;
      } finally {
        aiHandoffBusy = false;
      }
    }
  }

  /**
   * Procura comandos por CONTEUDO, nunca por estrutura do site. Camada 1 olha
   * blocos de codigo; camada 2 varre o texto da pagina inteira, para o caso de
   * a OpenAI mudar a renderizacao por completo.
   */
  function procurarComandos() {
    const composer = caixa();

    /**
     * So a caixa de digitar e excluida, e por identidade. Excluir qualquer
     * contenteditable seria um tiro no pe caso o ChatGPT torne os blocos de
     * codigo editaveis: o filtro descartaria justamente o que procuramos.
     */
    const ehNossaCaixa = (el) => !!composer && (el === composer || composer.contains(el));

    // Camada 1: elementos de codigo mais internos.
    const porCodigo = [];
    for (const el of document.querySelectorAll('pre, code')) {
      if (el.querySelector('pre, code')) continue; // deixa para o filho
      if (ehNossaCaixa(el)) continue;
      porCodigo.push(...extrairDe(el.innerText));
    }

    /**
     * Camada 2: texto cru da pagina inteira. Roda SEMPRE, nao so quando a
     * camada 1 falha, porque a renderizacao do bloco de codigo esta fora do
     * nosso controle. Esta camada nao depende de tag nenhuma.
     */
    const textoDaPagina = document.body ? document.body.innerText || '' : '';
    const porTexto = extrairDe(textoDaPagina);

    /**
     * As duas camadas costumam ver o MESMO comando, e isso nao pode virar duas
     * linhas. Mas o modelo tambem repete comandos de verdade ao longo da
     * conversa, e isso PRECISA virar linhas separadas. Entao a contagem final
     * de cada comando distinto e o maior numero de vezes que uma das camadas o
     * viu, nunca a soma.
     */
    const contar = (lista) => {
      const m = new Map();
      for (const commands of lista) {
        const t = JSON.stringify(commands);
        m.set(t, (m.get(t) || 0) + 1);
      }
      return m;
    };

    const c1 = contar(porCodigo);
    const c2 = contar(porTexto);

    // Ordem: o que a camada 2 viu segue a ordem da pagina, que e a da conversa.
    const ordem = [];
    const jaNaOrdem = new Set();
    for (const commands of [...porTexto, ...porCodigo]) {
      const t = JSON.stringify(commands);
      if (jaNaOrdem.has(t)) continue;
      jaNaOrdem.add(t);
      ordem.push({ texto: t, commands });
    }

    const achados = [];
    for (const { texto, commands } of ordem) {
      const vezes = Math.max(c1.get(texto) || 0, c2.get(texto) || 0);
      for (let i = 0; i < vezes; i++) {
        achados.push({ chave: chaveDe(commands, i), commands });
      }
    }

    const soNoTexto = [...c2.keys()].filter((t) => !c1.has(t)).length;
    if (soNoTexto) log(soNoTexto + ' comando(s) achado(s) so pelo texto cru');

    return achados;
  }

  // ======================================================================
  // Execucao
  // ======================================================================

  async function executar(registro, { enviarSozinho }) {
    if (busy) return;
    busy = true;

    const { commands } = registro;
    registro.botao.disabled = true;
    registro.mostrar.disabled = true;
    marcar(registro, 'rodando', 'executando...');
    log('executando', commands);

    const resultados = [];
    for (const cmd of commands) {
      const r = await bridgeCall(cmd);
      resultados.push({
        op: cmd.op,
        path: cmd.path,
        ...(r && r.ok
          ? { ok: true, ...r.result }
          : { ok: false, error: (r && r.error) || 'sem resposta do servidor' }),
      });
      if (!r || !r.ok) break;
    }

    registro.botao.disabled = false;
    registro.botao.textContent = 'Executar de novo';

    const falhou = resultados.some((r) => !r.ok);
    log('resultado', resultados);

    let corpo = JSON.stringify(resultados.length === 1 ? resultados[0] : resultados, null, 1);
    if (corpo.length > MAX_RESULT_CHARS) {
      corpo = corpo.slice(0, MAX_RESULT_CHARS)
        + '\n\n[CORTADO PELA EXTENSAO em ' + MAX_RESULT_CHARS + ' caracteres.'
        + ' Peca de novo em pedacos: para arquivo use start e end,'
        + ' para pasta use depth menor, para busca use maxResults menor.]';
    }
    const mensagem = '```fs-result\n' + corpo + '\n```';

    registro.resultadoTexto = mensagem;
    registro.mostrar.disabled = false;

    const colagem = colar(mensagem);
    if (!colagem.ok) {
      const copiou = await paraAreaDeTransferencia(mensagem);
      marcar(registro, 'erro', copiou
        ? 'nao consegui colar - esta na area de transferencia, use Ctrl+V'
        : 'nao consegui colar nem copiar: ' + colagem.motivo);
      busy = false;
      return;
    }

    if (falhou) {
      marcar(registro, 'erro', resultados[resultados.length - 1].error);

      // Em fluxo automatico (inclusive full_access), devolve o erro para a IA
      // imediatamente para que ela possa corrigir o comando sem intervencao
      // manual. O mesmo limite de encadeamento evita loops infinitos.
      if (enviarSozinho) {
        autoChain++;
        if (autoChain <= MAX_AUTO_CHAIN) {
          await sleep(200);
          const enviou = await enviarMensagem();
          if (!enviou) marcar(registro, 'erro', 'erro colado - aperte Enter para enviar');
        } else {
          marcar(registro, 'erro', 'erro colado - limite de encadeamento atingido');
        }
      }

      busy = false;
      return;
    }

    marcar(registro, 'ok', 'ok');

    if (enviarSozinho) {
      autoChain++;
      if (autoChain > MAX_AUTO_CHAIN) {
        marcar(registro, 'ok', 'colado - limite de encadeamento, envie voce');
        busy = false;
        return;
      }
      await sleep(200);
      const enviou = await enviarMensagem();
      if (!enviou) marcar(registro, 'ok', 'colado - aperte Enter para enviar');
    } else {
      marcar(registro, 'ok', 'colado - aperte Enter para enviar');
    }

    busy = false;
  }

  // ======================================================================
  // Varredura
  // ======================================================================

  async function varrer({ manual } = {}) {
    if (!contextoVivo()) {
      estadoConexao('extensao recarregada - aperte F5', 'bridge-warn');
      return 0;
    }

    const cfg = await config();
    const achados = procurarComandos();

    if (manual) {
      log('varredura manual: ' + achados.length + ' comando(s) na pagina, '
        + conhecidos.size + ' ja conhecido(s)');
    }

    // Primeira varredura depois de carregar/recarregar a extensao: tudo que ja
    // estava na conversa vira historico. Nao cria botoes e, principalmente, nao
    // executa comandos antigos automaticamente. Se o mesmo comando aparecer de
    // novo depois, a contagem de repeticao gera uma chave nova e ele funciona.
    if (!baselinePronto) {
      for (const { chave, commands } of achados) {
        conhecidos.set(chave, {
          commands,
          row: null,
          botao: null,
          estado: null,
          state: 'historico',
        });
      }
      baselinePronto = true;
      log('baseline criado: ' + achados.length + ' comando(s) antigos ignorados para execucao');
      return achados.length;
    }

    let novos = 0;
    let ultimoNovo = null;

    for (const { chave, commands } of achados) {
      let registro = conhecidos.get(chave);
      // Se o React apagou a linha do painel, refaz.
      if (registro && registro.row && !document.documentElement.contains(registro.row)) {
        conhecidos.delete(chave);
        registro = null;
      }
      if (!registro) {
        registro = criarLinha(chave, commands);
        novos++;
        ultimoNovo = registro;
      }
    }

    // So um comando descoberto NESTA varredura pode executar automaticamente.
    // Nunca reutiliza um registro antigo/pendente apenas porque agora existe
    // full_access ou porque o DOM foi reordenado.
    if (ultimoNovo && ultimoNovo.state === 'novo' && cfg.token && !gerando()) {
      const escreve = ultimoNovo.commands.some((c) => WRITE_OPS.has(c));
      let fullAccess = false;
      let fullAccessWrite = false;

      // Consulta o modo REAL do servidor para todos os comandos. Assim,
      // full_access significa automacao completa (inclusive read/list/search),
      // enquanto escritas ainda exigem writeAll explicitamente habilitado.
      const acesso = await bridgeCall({ op: 'roots' });
      const accessInfo = acesso?.result?.access || acesso?.access;
      fullAccess = acesso?.ok === true
        && accessInfo?.mode === 'full_access';
      fullAccessWrite = fullAccess && accessInfo?.writeAll === true;

      const autoWriteBuilder = escreve
        && cfg.aiAutoWrite === true
        && cfg.aiLoopActive === true
        && papelIa === 'builder';
      const autoRunPermitido = cfg.autoRun === true
        || fullAccess
        || (cfg.aiLoopActive === true && ['builder', 'reviewer'].includes(papelIa));

      if (escreve && !fullAccessWrite && !autoWriteBuilder) {
        marcar(ultimoNovo, 'espera', 'escrita: precisa do seu clique');
      } else if (autoRunPermitido) {
        executar(ultimoNovo, { enviarSozinho: true });
      }
    } else if (ultimoNovo && ultimoNovo.state === 'novo' && !cfg.token) {
      marcar(ultimoNovo, 'espera', 'configure o token na extensao');
    }

    if (novos) log(novos + ' comando(s) novo(s) no painel');
    return achados.length;
  }

  function varrerSeguro(opts) {
    try {
      const p = varrer(opts);
      if (p && p.catch) p.catch((e) => log('erro na varredura:', e.message));
      return p;
    } catch (e) {
      log('erro na varredura:', e.message);
      return Promise.resolve(0);
    }
  }

  // ======================================================================
  // Conexao e ciclo de vida
  // ======================================================================

  async function conferirConexao() {
    if (!contextoVivo()) {
      estadoConexao('extensao recarregada - aperte F5', 'bridge-warn');
      return;
    }
    const cfg = await config();
    if (!cfg.token) {
      estadoConexao('falta o token', 'bridge-warn');
      return;
    }
    const r = await enviarComRetry({ type: 'bridge-ping' });
    if (r && r.ok) estadoConexao('conectado', 'bridge-ok');
    else estadoConexao('servidor offline - abra o iniciar.bat', 'bridge-warn');
  }

  let timer = null;
  const observador = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (document.visibilityState === 'visible' && !busy && !gerando()) {
        varrerSeguro();
        processarAiHandoffs().catch((e) => log('erro no orquestrador:', e.message));
      }
    }, 700);
  });

  let papelIa = 'none';

  function atualizarPapel(role) {
    papelIa = ['builder', 'reviewer'].includes(role) ? role : 'none';
    if (!painel) return;
    const titulo = painel.querySelector('.bridge-title');
    if (!titulo) return;
    const sufixo = papelIa === 'builder'
      ? ' · Builder'
      : papelIa === 'reviewer'
        ? ' · Reviewer'
        : '';
    titulo.textContent = 'AI Bridge · ' + PROVIDER_LABEL + sufixo;
  }

  async function registrarAbaIa() {
    const r = await enviarComRetry({ type: 'ai-register', provider: PROVIDER });
    if (r && r.ok && r.tab) atualizarPapel(r.tab.role);
    return r;
  }

  function iniciar() {
    montarPainel();
    atualizarPapel('none');
    observador.observe(document.body, { childList: true, subtree: true });

    // O MutationObserver ja cobre mudancas normais da conversa. O timer abaixo
    // e apenas fallback caso alguma atualizacao passe despercebida. Evita
    // reprocessar o DOM inteiro a cada 2s sem necessidade e reduz uso de CPU.
    setInterval(() => {
      if (document.visibilityState === 'visible' && !busy && !gerando()) {
        varrerSeguro();
        processarAiHandoffs().catch((e) => log('erro no orquestrador:', e.message));
      }
    }, 8000);

    // Re-registra periodicamente porque o service worker do MV3 pode dormir e
    // perder o mapa em memoria das abas entre um uso e outro.
    setInterval(() => {
      if (document.visibilityState === 'visible') {
        registrarAbaIa();
        conferirConexao();
      }
    }, 30000);

    registrarAbaIa();
    conferirConexao();
    varrerSeguro({ manual: true });
    log('ativo nesta aba como', PROVIDER_LABEL);
  }

  chrome.runtime.onMessage.addListener((msg, _s, responder) => {
    if (msg.type === 'force-scan') {
      varrerSeguro({ manual: true }).then((n) => responder({
        ok: true,
        found: n,
        conhecidos: conhecidos.size,
      }));
      return true;
    }
    if (msg.type === 'insert-text') {
      responder(colar(msg.text));
      return false;
    }
    if (msg.type === 'ai-identify') {
      responder({ ok: true, provider: PROVIDER, role: papelIa, title: document.title });
      return false;
    }
    if (msg.type === 'ai-context') {
      const editor = caixa();
      const draft = editor ? textoDaCaixa(editor).trim() : '';
      let recentText = document.body ? (document.body.innerText || '') : '';

      // Evita incluir o painel do proprio bridge no contexto e limita o custo
      // de transportar conversas enormes entre abas.
      if (painel && painel.innerText) {
        recentText = recentText.replace(painel.innerText, '');
      }
      const maxChars = Math.max(2000, Math.min(Number(msg.maxChars) || 12000, 30000));
      if (recentText.length > maxChars) recentText = recentText.slice(-maxChars);

      responder({
        ok: true,
        provider: PROVIDER,
        role: papelIa,
        title: document.title,
        url: location.href,
        draft,
        recentText,
      });
      return false;
    }
    if (msg.type === 'ai-role-updated') {
      atualizarPapel(msg.role);
      responder({ ok: true, provider: PROVIDER, role: papelIa });
      return false;
    }
    if (msg.type === 'ai-handoff') {
      (async () => {
        // O prompt de handoff ensina a IA mostrando um bloco ai-bridge de
        // exemplo. Marque esses blocos como conhecidos ANTES de cola-los para
        // que o scanner nunca confunda template recebido com resposta nova.
        for (const template of extrairAiBridge(msg.text)) {
          aiHandoffsConhecidos.add(JSON.stringify(template));
        }
        // A partir daqui o que aparecer de novo na conversa ja e resposta da
        // IA, nao historico. Isso evita perder a primeira resposta caso o
        // scanner so volte a rodar depois que a geracao terminar.
        aiBaselinePronto = true;

        // Cada handoff abre uma nova etapa logica do ciclo. Zera apenas a trava
        // de encadeamento automatico para que varias rodadas nao compartilhem
        // o mesmo contador de 25 comandos.
        autoChain = 0;

        if (gerando()) {
          responder({ ok: false, error: PROVIDER_LABEL + ' ainda esta gerando uma resposta' });
          return;
        }

        const editor = caixa();
        if (!editor) {
          responder({ ok: false, error: 'nao achei a caixa de mensagem do ' + PROVIDER_LABEL });
          return;
        }

        if (textoDaCaixa(editor).trim()) {
          const replaceDraft = !!(msg.meta && msg.meta.replaceDraft);
          if (!replaceDraft) {
            responder({ ok: false, error: 'a caixa do ' + PROVIDER_LABEL + ' ja contem texto; handoff nao sobrescreveu o rascunho' });
            return;
          }
          if (!limparCaixa(editor)) {
            responder({ ok: false, error: 'nao consegui limpar o rascunho atual do ' + PROVIDER_LABEL });
            return;
          }
        }

        const inseriu = colar(msg.text);
        if (!inseriu.ok) {
          responder({ ok: false, error: inseriu.motivo || 'falha ao inserir handoff' });
          return;
        }

        const autoSend = !!(msg.meta && msg.meta.autoSend);
        if (!autoSend) {
          responder({ ok: true, inserted: true, sent: false, provider: PROVIDER, role: papelIa });
          return;
        }

        await sleep(200);
        const sent = await enviarMensagem();
        responder({
          ok: sent,
          inserted: true,
          sent,
          provider: PROVIDER,
          role: papelIa,
          ...(sent ? {} : { error: 'texto inserido, mas nao consegui clicar em enviar' }),
        });
      })();
      return true;
    }
    if (msg.type === 'chat-prompt') {
      enviarPromptDoChat(String(msg.text || '')).then(responder, (e) => responder({ ok: false, error: e.message }));
      return true;
    }
    return false;
  });

  if (document.body) iniciar();
  else document.addEventListener('DOMContentLoaded', iniciar);
})();
