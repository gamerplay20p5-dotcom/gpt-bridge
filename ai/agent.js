'use strict';
/**
 * Laco de ferramentas: manda a conversa para o modelo; se ele pedir uma
 * ferramenta, executa localmente e devolve o resultado; repete ate o modelo
 * responder sem pedir ferramenta ou ate o limite de passos.
 */

const TOOL_RESULT_CHARS = 30000;

function truncar(texto, limite) {
  if (texto.length <= limite) return texto;
  return texto.slice(0, limite)
    + '\n...[truncado: ' + (texto.length - limite) + ' caracteres omitidos; use read com start/end para ver o resto]';
}

async function runAgent({ client, model, messages, tools, executeTool, maxSteps = 12, onUsage }) {
  const msgs = [...messages];
  const inicio = messages.length;
  let passos = 0;

  for (;;) {
    const resp = await client.chatCompletion({ model, messages: msgs, tools });
    if (onUsage && resp && resp.usage) await onUsage(resp.usage);

    const msg = resp && resp.choices && resp.choices[0] && resp.choices[0].message;
    if (!msg) throw new Error('a API respondeu sem mensagem');

    const chamadas = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const guardada = { role: 'assistant', content: msg.content ?? null };
    if (chamadas.length) guardada.tool_calls = chamadas;
    msgs.push(guardada);

    if (!chamadas.length) {
      return { text: msg.content || '', newMessages: msgs.slice(inicio), steps: passos };
    }

    passos += 1;
    if (passos > maxSteps) {
      const erro = new Error('limite de ' + maxSteps + ' passos de ferramenta atingido (ai.maxToolSteps)');
      erro.status = 422;
      throw erro;
    }

    for (const call of chamadas) {
      const fn = call.function || {};
      let saida = null;
      let args = {};
      try {
        args = JSON.parse(fn.arguments || '{}');
      } catch {
        saida = { ok: false, error: 'argumentos invalidos (nao e JSON)' };
      }
      if (!saida) {
        try {
          saida = { ok: true, result: await executeTool(fn.name, args) };
        } catch (e) {
          saida = { ok: false, error: (e && e.message) || String(e) };
        }
      }
      msgs.push({ role: 'tool', tool_call_id: call.id, content: truncar(JSON.stringify(saida), TOOL_RESULT_CHARS) });
    }
  }
}

module.exports = { runAgent, TOOL_RESULT_CHARS };
