'use strict';
/**
 * Servico de IA via API: junta cliente, ferramentas, laco do agente,
 * persistencia em JSON e controle de gasto. O server.js cria uma instancia e
 * expoe as operacoes aiChat, aiModels, aiStatus, aiUsage, aiConversations,
 * aiConversation e aiSetKey.
 */

const crypto = require('crypto');
const path = require('path');
const { ApiError, KEY_RE, criarCliente, chaveDaApi, origemDaChave, gravarChaveArquivo } = require('./openai');
const { createStore } = require('./store');
const { custoEstimado, arredondar } = require('./cost');
const { definicoes, criarExecutor } = require('./tools');
const { runAgent } = require('./agent');

const DEFAULTS = {
  enabled: true,
  baseUrl: 'https://api.openai.com/v1',
  defaultModel: '',
  models: [],
  maxToolSteps: 12,
  timeoutMs: 120000,
  maxHistoryMessages: 40,
  dailyTokenLimit: 0,
  dailyBudgetUsd: 0,
  monthlyBudgetUsd: 0,
  pricing: {},
};

const MAX_MESSAGE_CHARS = 50000;

// Prompt fixo de proposito: um inicio estavel aproveita o cache de prompt da API.
const SYSTEM_PROMPT = [
  'Voce e um assistente que trabalha com arquivos reais do PC do usuario por meio de ferramentas.',
  'Antes de afirmar algo sobre um arquivo ou pasta, leia com as ferramentas (roots, list, read, readMany, find, search, stat).',
  'Arquivos grandes: leia por partes com start/end em vez do arquivo inteiro.',
  'Nesta versao voce NAO consegue alterar arquivos. Se o usuario pedir uma mudanca, mostre exatamente o que trocar.',
  'Responda no idioma do usuario, de forma direta.',
].join('\n');

const agoraIso = () => new Date().toISOString();

/** Ultimas N mensagens, comecando sempre numa mensagem do usuario (nunca no meio de uma chamada de ferramenta). */
function janelaDeHistorico(mensagens, max) {
  if (!Array.isArray(mensagens) || !mensagens.length) return [];
  let inicio = Math.max(0, mensagens.length - Math.max(2, max));
  while (inicio < mensagens.length && mensagens[inicio].role !== 'user') inicio++;
  return mensagens.slice(inicio);
}

function createAiService({ rootDir, getConfig, executeOp }) {
  const secretsPath = path.join(rootDir, 'secrets.json');
  const store = createStore(rootDir);

  function config() {
    const c = { ...DEFAULTS, ...(getConfig() || {}) };
    c.models = Array.isArray(c.models) ? c.models.map(String) : [];
    c.pricing = c.pricing && typeof c.pricing === 'object' ? c.pricing : {};
    return c;
  }

  function exigeChave(c) {
    return /(^|\.)api\.openai\.com$/i.test(new URL(c.baseUrl).hostname);
  }

  function cliente(c) {
    if (exigeChave(c) && !chaveDaApi(secretsPath)) {
      throw new ApiError(401, 'sem chave da API: salve com aiSetKey (popup/pagina local) ou defina a variavel OPENAI_API_KEY');
    }
    return criarCliente({ baseUrl: c.baseUrl, apiKey: chaveDaApi(secretsPath), timeoutMs: c.timeoutMs });
  }

  async function verificarOrcamento(c) {
    const u = await store.resumoUso();
    if (c.dailyTokenLimit > 0 && u.hoje.tokens >= c.dailyTokenLimit) {
      throw new ApiError(429, 'limite diario de tokens atingido (' + u.hoje.tokens + ' de ' + c.dailyTokenLimit
        + '). Ajuste ai.dailyTokenLimit no config.json');
    }
    if (c.dailyBudgetUsd > 0 && u.hoje.custoUsd >= c.dailyBudgetUsd) {
      throw new ApiError(429, 'orcamento diario atingido (US$ ' + u.hoje.custoUsd + ' de ' + c.dailyBudgetUsd
        + '). Ajuste ai.dailyBudgetUsd no config.json');
    }
    if (c.monthlyBudgetUsd > 0 && u.mes.custoUsd >= c.monthlyBudgetUsd) {
      throw new ApiError(429, 'orcamento mensal atingido (US$ ' + u.mes.custoUsd + ' de ' + c.monthlyBudgetUsd
        + '). Ajuste ai.monthlyBudgetUsd no config.json');
    }
  }

  async function chat({ message, conversationId, model } = {}) {
    const c = config();
    if (!c.enabled) throw new ApiError(403, 'API desativada (ai.enabled = false no config.json)');
    if (typeof message !== 'string' || !message.trim()) throw new ApiError(400, 'mensagem vazia');
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new ApiError(400, 'mensagem grande demais (limite ' + MAX_MESSAGE_CHARS + ' caracteres)');
    }
    const modelo = String(model || c.defaultModel || '').trim();
    if (!modelo) {
      throw new ApiError(400, 'nenhum modelo escolhido: defina ai.defaultModel no config.json (aiModels lista os disponiveis)');
    }
    if (c.models.length && !c.models.includes(modelo)) {
      throw new ApiError(400, 'modelo fora da lista permitida em ai.models: ' + modelo);
    }
    const api = cliente(c);
    await verificarOrcamento(c);

    const id = conversationId ? String(conversationId) : crypto.randomUUID();
    if (!store.idValido(id)) throw new ApiError(400, 'id de conversa invalido');

    return store.comFila(id, async () => {
      const conv = (await store.carregar(id)) || { id, title: '', createdAt: agoraIso(), messages: [] };
      const userMsg = { role: 'user', content: message };
      const messages = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...janelaDeHistorico(conv.messages, c.maxHistoryMessages),
        userMsg,
      ];

      const totais = { input: 0, output: 0, cached: 0, chamadas: 0, custoUsd: 0, precificado: true };
      const resp = await runAgent({
        client: api,
        model: modelo,
        messages,
        tools: definicoes(),
        executeTool: criarExecutor(executeOp),
        maxSteps: c.maxToolSteps,
        onUsage: async (uso) => {
          const reg = {
            input: uso.prompt_tokens || 0,
            output: uso.completion_tokens || 0,
            cached: (uso.prompt_tokens_details && uso.prompt_tokens_details.cached_tokens) || 0,
          };
          const custo = custoEstimado(c.pricing, modelo, reg);
          totais.input += reg.input;
          totais.output += reg.output;
          totais.cached += reg.cached;
          totais.chamadas += 1;
          if (custo == null) totais.precificado = false;
          else totais.custoUsd = arredondar(totais.custoUsd + custo);
          await store.registrarUso({ modelo, ...reg, custoUsd: custo });
        },
      });

      conv.messages.push(userMsg, ...resp.newMessages);
      conv.model = modelo;
      conv.updatedAt = agoraIso();
      if (!conv.title) conv.title = message.trim().slice(0, 60);
      await store.salvar(conv);

      return { text: resp.text, conversationId: id, model: modelo, provider: 'openai', toolSteps: resp.steps, usage: totais };
    });
  }

  async function models() {
    const c = config();
    const r = await cliente(c).listModels();
    let ids = (Array.isArray(r && r.data) ? r.data : []).map((m) => m.id).filter(Boolean).sort();
    if (c.models.length) ids = ids.filter((m) => c.models.includes(m));
    return { models: ids, allowlist: c.models, defaultModel: c.defaultModel };
  }

  function status() {
    const c = config();
    return {
      enabled: c.enabled,
      baseUrl: c.baseUrl,
      defaultModel: c.defaultModel,
      models: c.models,
      hasKey: !!chaveDaApi(secretsPath),
      keySource: origemDaChave(secretsPath),
      limits: {
        dailyTokenLimit: c.dailyTokenLimit,
        dailyBudgetUsd: c.dailyBudgetUsd,
        monthlyBudgetUsd: c.monthlyBudgetUsd,
        modelosComPreco: Object.keys(c.pricing),
      },
    };
  }

  async function setKey({ key } = {}) {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!KEY_RE.test(k)) throw new ApiError(400, 'chave invalida (texto sem espacos, 20 a 300 caracteres)');
    await gravarChaveArquivo(secretsPath, k);
    return {
      saved: true,
      keySource: origemDaChave(secretsPath),
      aviso: process.env.OPENAI_API_KEY ? 'a variavel OPENAI_API_KEY continua tendo prioridade sobre o arquivo' : undefined,
    };
  }

  async function usage() {
    const c = config();
    return {
      ...(await store.resumoUso()),
      limits: { dailyTokenLimit: c.dailyTokenLimit, dailyBudgetUsd: c.dailyBudgetUsd, monthlyBudgetUsd: c.monthlyBudgetUsd },
    };
  }

  async function getConversation({ id } = {}) {
    if (!store.idValido(id)) throw new ApiError(400, 'id de conversa invalido');
    const conv = await store.carregar(id);
    if (!conv) throw new ApiError(404, 'conversa nao encontrada: ' + id);
    return conv;
  }

  return {
    chat,
    models,
    status,
    setKey,
    usage,
    listConversations: () => store.listar(),
    getConversation,
  };
}

module.exports = { createAiService, janelaDeHistorico, SYSTEM_PROMPT };
