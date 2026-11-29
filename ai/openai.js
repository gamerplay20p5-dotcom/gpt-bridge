'use strict';
/**
 * Cliente HTTP minimo para APIs compativeis com OpenAI (Chat Completions).
 * Sem dependencias: usa o fetch nativo do Node 18+. O baseUrl e configuravel,
 * entao o mesmo cliente serve para Ollama/LM Studio (ex.: http://127.0.0.1:11434/v1).
 */

const fs = require('fs');
const fsp = fs.promises;

const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504]);
const KEY_RE = /^[\x21-\x7e]{20,300}$/;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function lerChaveArquivo(secretsPath) {
  try {
    const raw = fs.readFileSync(secretsPath, 'utf8').replace(/^﻿/, '');
    const data = JSON.parse(raw);
    return typeof data.openaiApiKey === 'string' ? data.openaiApiKey.trim() : '';
  } catch {
    return '';
  }
}

/** Variavel de ambiente tem prioridade sobre o secrets.json. */
function origemDaChave(secretsPath) {
  if ((process.env.OPENAI_API_KEY || '').trim()) return 'env';
  if (lerChaveArquivo(secretsPath)) return 'arquivo';
  return null;
}

function chaveDaApi(secretsPath) {
  return (process.env.OPENAI_API_KEY || '').trim() || lerChaveArquivo(secretsPath);
}

async function gravarChaveArquivo(secretsPath, key) {
  const tmp = secretsPath + '.' + process.pid + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify({ openaiApiKey: key }, null, 2), { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmp, secretsPath);
}

function mensagemDeErro(texto, status) {
  try {
    const json = JSON.parse(texto);
    const e = json && json.error;
    if (e && typeof e.message === 'string') return { msg: e.message, code: e.code || e.type || '' };
    if (typeof e === 'string') return { msg: e, code: '' };
  } catch {}
  return { msg: String(texto || '').slice(0, 300) || 'HTTP ' + status, code: '' };
}

function statusDeErro(status) {
  if (status === 401 || status === 429) return status;
  if (status >= 400 && status < 500) return 400;
  return 502;
}

function traduzirErro(status, msg) {
  if (status === 401) return 'chave de API invalida ou ausente (' + msg + ')';
  if (status === 429) return 'limite de uso/cota da API: ' + msg;
  return 'erro da API (HTTP ' + status + '): ' + msg;
}

function criarCliente({ baseUrl, apiKey, timeoutMs = 120000 }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new ApiError(400, 'ai.baseUrl invalido no config.json');
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = 'Bearer ' + apiKey;

  async function pedir(caminho, { method = 'GET', body } = {}) {
    let ultimo = null;
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let repetir = false;
      try {
        const res = await fetch(base + caminho, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
        const texto = await res.text();
        if (res.ok) {
          try {
            return texto ? JSON.parse(texto) : {};
          } catch {
            throw new ApiError(502, 'a API respondeu algo que nao e JSON');
          }
        }
        const { msg, code } = mensagemDeErro(texto, res.status);
        ultimo = new ApiError(statusDeErro(res.status), traduzirErro(res.status, msg));
        // Cota esgotada nao melhora tentando de novo.
        repetir = RETRY_STATUS.has(res.status) && code !== 'insufficient_quota';
      } catch (e) {
        if (e instanceof ApiError) throw e;
        ultimo = new ApiError(502, controller.signal.aborted
          ? 'a API demorou demais (timeout de ' + timeoutMs + ' ms)'
          : 'falha de rede ao falar com a API: ' + (e.cause && e.cause.code ? e.cause.code : e.message));
        repetir = true;
      } finally {
        clearTimeout(timer);
      }
      if (!repetir) break;
      if (tentativa < 3) await sleep(800 * 2 ** (tentativa - 1));
    }
    throw ultimo;
  }

  return {
    chatCompletion({ model, messages, tools }) {
      const body = { model, messages };
      if (tools && tools.length) {
        body.tools = tools;
        body.tool_choice = 'auto';
      }
      return pedir('/chat/completions', { method: 'POST', body });
    },
    listModels() {
      return pedir('/models');
    },
  };
}

module.exports = { ApiError, KEY_RE, criarCliente, chaveDaApi, origemDaChave, gravarChaveArquivo };
