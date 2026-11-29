'use strict';
/**
 * Ferramentas que o modelo pode chamar pela API. Cada uma aponta para uma
 * operacao ja existente no objeto `ops` do server.js, entao todas as regras de
 * seguranca (safeResolve, roots, accessMode) continuam valendo.
 *
 * Nesta versao so ha ferramentas de LEITURA. Escrita entra junto com o fluxo de
 * aprovacao (Fase 3 do plano). addRoot/removeRoot/setAccess/aiSetKey nunca
 * viram ferramenta: o modelo nao pode ampliar a propria permissao.
 */

const str = (description) => ({ type: 'string', description });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });

const READ_TOOLS = [
  {
    name: 'roots',
    description: 'Lista as pastas liberadas e o modo de acesso atual.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'list',
    description: 'Lista o conteudo de uma pasta. Caminhos relativos partem da primeira pasta liberada.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Caminho da pasta.'),
        depth: int('Profundidade (1 a 6).', { minimum: 1, maximum: 6 }),
      },
      required: ['path'],
    },
  },
  {
    name: 'read',
    description: 'Le um arquivo de texto. Use start/end (linhas) para ler por partes arquivos grandes.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Caminho do arquivo.'),
        start: int('Linha inicial (1 = primeira).'),
        end: int('Linha final (inclusiva).'),
      },
      required: ['path'],
    },
  },
  {
    name: 'readMany',
    description: 'Le ate 20 arquivos ou trechos de uma vez.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: { path: str('Caminho do arquivo.'), start: int('Linha inicial.'), end: int('Linha final.') },
            required: ['path'],
          },
        },
      },
      required: ['items'],
    },
  },
  {
    name: 'find',
    description: 'Acha arquivos pelo nome, com curinga (ex.: *.lua).',
    parameters: {
      type: 'object',
      properties: { pattern: str('Padrao do nome.'), path: str('Pasta onde procurar.') },
      required: ['pattern'],
    },
  },
  {
    name: 'search',
    description: 'Procura um texto dentro dos arquivos.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Texto a procurar.'),
        path: str('Pasta onde procurar.'),
        glob: str('Filtro de nome de arquivo (ex.: *.js).'),
        regex: { type: 'boolean', description: 'Tratar query como expressao regular.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'summary',
    description: 'Visao geral de uma pasta: linguagens, maiores arquivos, manifestos e inicio do README. Use antes de explorar.',
    parameters: { type: 'object', properties: { path: str('Pasta.') } },
  },
  {
    name: 'outline',
    description: 'Lista funcoes, classes e imports de um arquivo com numero de linha, sem ler o arquivo todo.',
    parameters: { type: 'object', properties: { path: str('Arquivo.') }, required: ['path'] },
  },
  {
    name: 'grep',
    description: 'Busca rapida de texto/regex com linhas de contexto. Prefira a "search" quando precisar de contexto.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Texto ou regex.'),
        path: str('Pasta onde procurar.'),
        glob: str('Filtro de nome, aceita lista separada por virgula (ex.: *.js,*.ts).'),
        regex: { type: 'boolean', description: 'Tratar query como regex.' },
        wholeWord: { type: 'boolean', description: 'So palavra inteira.' },
        caseSensitive: { type: 'boolean', description: 'Diferenciar maiusculas.' },
        context: int('Linhas de contexto antes/depois (0 a 10).', { minimum: 0, maximum: 10 }),
      },
      required: ['query'],
    },
  },
  {
    name: 'stat',
    description: 'Tamanho e data de modificacao de um arquivo ou pasta.',
    parameters: { type: 'object', properties: { path: str('Caminho.') }, required: ['path'] },
  },
];

const NOMES = new Set(READ_TOOLS.map((t) => t.name));

function definicoes() {
  return READ_TOOLS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function criarExecutor(executeOp) {
  return async function executar(nome, args) {
    if (!NOMES.has(nome)) throw new Error('ferramenta nao disponivel: ' + nome);
    return executeOp(nome, args && typeof args === 'object' ? args : {});
  };
}

module.exports = { definicoes, criarExecutor, NOMES_FERRAMENTAS: NOMES };
