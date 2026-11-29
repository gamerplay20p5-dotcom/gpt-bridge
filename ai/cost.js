'use strict';
/**
 * Custo estimado de uma chamada a partir da tabela ai.pricing do config.json.
 * Precos em dolar por 1 milhao de tokens: { "modelo": { "input": 0, "cachedInput": 0, "output": 0 } }.
 * Os precos mudam com o tempo, por isso ficam no config e nao no codigo.
 * Retorna null quando o modelo nao tem preco cadastrado.
 */
function custoEstimado(pricing, model, uso) {
  const p = pricing && pricing[model];
  if (!p) return null;
  const input = uso.input || 0;
  const cached = Math.min(uso.cached || 0, input);
  const precoCache = p.cachedInput ?? p.input ?? 0;
  const custo = ((input - cached) * (p.input || 0) + cached * precoCache + (uso.output || 0) * (p.output || 0)) / 1e6;
  return arredondar(custo);
}

function arredondar(valor) {
  return Math.round(valor * 1e6) / 1e6;
}

module.exports = { custoEstimado, arredondar };
