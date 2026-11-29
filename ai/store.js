'use strict';
/**
 * Persistencia local em JSON: conversas em data/conversations/<id>.json e uso
 * de tokens em data/usage.json. Escrita atomica (arquivo temporario + rename) e
 * uma fila por chave para que duas chamadas simultaneas nao se atropelem.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { arredondar } = require('./cost');

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const pad = (n) => String(n).padStart(2, '0');

function diaHoje() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

async function lerJson(file) {
  try {
    return JSON.parse((await fsp.readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function escreverJson(file, obj) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

function createStore(rootDir) {
  const dataDir = path.join(rootDir, 'data');
  const convDir = path.join(dataDir, 'conversations');
  const usageFile = path.join(dataDir, 'usage.json');
  const filas = new Map();
  let filaUso = Promise.resolve();

  function comFila(chave, fn) {
    const anterior = filas.get(chave) || Promise.resolve();
    const atual = anterior.then(fn);
    const guarda = atual.catch(() => {});
    filas.set(chave, guarda);
    guarda.then(() => {
      if (filas.get(chave) === guarda) filas.delete(chave);
    });
    return atual;
  }

  const arquivoConversa = (id) => path.join(convDir, id + '.json');

  async function carregar(id) {
    return lerJson(arquivoConversa(id));
  }

  async function salvar(conv) {
    await escreverJson(arquivoConversa(conv.id), conv);
  }

  async function listar() {
    let nomes;
    try {
      nomes = await fsp.readdir(convDir);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    const out = [];
    for (const nome of nomes) {
      if (!nome.endsWith('.json')) continue;
      const c = await lerJson(path.join(convDir, nome)).catch(() => null);
      if (!c) continue;
      out.push({
        id: c.id,
        title: c.title || '',
        model: c.model || '',
        updatedAt: c.updatedAt || '',
        messages: Array.isArray(c.messages) ? c.messages.length : 0,
      });
    }
    out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return out;
  }

  function registrarUso({ modelo, input, output, cached, custoUsd }) {
    const p = filaUso.then(async () => {
      const dados = (await lerJson(usageFile)) || { dias: {} };
      const hoje = diaHoje();
      const dia = dados.dias[hoje] || (dados.dias[hoje] = {});
      const linha = dia[modelo] || (dia[modelo] = {
        chamadas: 0, input: 0, output: 0, cached: 0, custoUsd: 0, precificado: true,
      });
      linha.chamadas += 1;
      linha.input += input;
      linha.output += output;
      linha.cached += cached;
      if (custoUsd == null) linha.precificado = false;
      else linha.custoUsd = arredondar(linha.custoUsd + custoUsd);
      await escreverJson(usageFile, dados);
    });
    filaUso = p.catch(() => {});
    return p;
  }

  async function resumoUso() {
    await filaUso;
    const dados = (await lerJson(usageFile)) || { dias: {} };
    const hoje = diaHoje();
    const mes = hoje.slice(0, 7);
    const vazio = () => ({ tokens: 0, input: 0, output: 0, cached: 0, custoUsd: 0, chamadas: 0, precificado: true });
    const r = { dia: hoje, hoje: vazio(), mes: vazio(), hojePorModelo: dados.dias[hoje] || {} };
    for (const [d, modelos] of Object.entries(dados.dias)) {
      const alvos = [];
      if (d === hoje) alvos.push(r.hoje);
      if (d.startsWith(mes)) alvos.push(r.mes);
      for (const linha of Object.values(modelos)) {
        for (const a of alvos) {
          a.input += linha.input;
          a.output += linha.output;
          a.cached += linha.cached;
          a.tokens += linha.input + linha.output;
          a.custoUsd = arredondar(a.custoUsd + linha.custoUsd);
          a.chamadas += linha.chamadas;
          if (!linha.precificado) a.precificado = false;
        }
      }
    }
    return r;
  }

  return {
    comFila,
    carregar,
    salvar,
    listar,
    registrarUso,
    resumoUso,
    idValido: (id) => ID_RE.test(String(id || '')),
  };
}

module.exports = { createStore };
