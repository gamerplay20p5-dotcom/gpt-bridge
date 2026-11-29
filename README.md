# GPT Bridge

Ponte entre o ChatGPT do navegador e as pastas do seu PC. O ChatGPT passa a
conseguir listar, ler, buscar e editar arquivos reais na sua maquina, em vez de
adivinhar o conteudo deles.

- Sem dependencias externas: so Node.js (18 ou mais novo).
- O servidor escuta apenas em `127.0.0.1` e exige um token em todo pedido.
- Voce escolhe quais pastas ficam liberadas. Escritas pedem seu clique.

## Como funciona

```
ChatGPT (navegador)  ->  extensao  ->  servidor local (Node)  ->  suas pastas
        ^                                                              |
        +--------------- resultado volta para o chat -----------------+
```

1. **Servidor local (`server.js`)**: e quem de fato le e escreve no disco. So
   enxerga as pastas liberadas no `config.json`.
2. **Extensao do navegador (`extension/`)**: observa o chat. Quando o ChatGPT
   escreve um bloco de codigo marcado como `fs` com um comando em JSON, a
   extensao envia o comando ao servidor e cola o resultado de volta no chat.
3. **ChatGPT**: recebe instrucoes (copiadas pelo popup da extensao) que
   ensinam o formato dos comandos. Ele pede, a extensao executa, ele continua.
4. **Extensao do VS Code (`vscode-bridge/`, opcional)**: liga o servidor ao
   VS Code: chat lateral, simbolos e referencias do language server, rename,
   edicao em lote desfazivel com Ctrl+Z.

Exemplo de comando que o ChatGPT escreve (a extensao executa sozinha):

````
```fs
{"op":"grep","query":"menuEmprego","glob":"*.lua","context":2}
```
````

Leituras rodam automaticamente. Escritas (`write`, `edit`, `patch`, `remove`...)
esperam voce clicar em **Executar**, a menos que voce ligue o modo de acesso total.

## Instalacao

### 1. Ligar o servidor

```bash
git clone https://github.com/gamerplay20p5-dotcom/gpt-bridge.git
cd gpt-bridge
node server.js        # no Windows, tambem serve dar dois cliques em iniciar.bat
```

Na primeira execucao o `config.json` e criado a partir do `config.example.json`
e um token aleatorio e gerado. O servidor mostra o token na janela:

```
TOKEN (cole na extensao):
<um valor hexadecimal gerado so para a sua maquina>
```

Deixe a janela aberta enquanto usar. Fechou, a ponte cai.

### 2. Liberar uma pasta

Edite `config.json` e coloque a pasta do seu projeto em `roots`:

```json
"roots": ["C:/Users/voce/Documents/meu-projeto"]
```

Ou use o campo **Liberar mais uma pasta** no popup da extensao.

### 3. Instalar a extensao do navegador

1. Abra `chrome://extensions` (no Edge: `edge://extensions`)
2. Ligue o **Modo do desenvolvedor**
3. Clique em **Carregar sem compactacao** e escolha a pasta `extension/`
4. Clique no icone da extensao, cole o token, **Salvar** e **Testar conexao**
5. Clique em **Copiar instrucoes para o ChatGPT** e cole em **Personalizar o
   ChatGPT** (instrucoes personalizadas), ou como primeira mensagem de uma conversa

### 4. Extensao do VS Code (opcional)

1. Abra a pasta `vscode-bridge/` no VS Code e aperte `F5`
   (ou empacote com `npx @vscode/vsce package` e instale o `.vsix`)
2. Rode `GPT Bridge: Configurar token` e informe o token do servidor
3. Rode `GPT Bridge: Testar conexao`

## Operacoes

### Navegar e ler

| Operacao | Para que serve |
|---|---|
| `roots` | Pastas liberadas e nivel de acesso |
| `list` | Conteudo de uma pasta (`depth` ate 6, `includeSize`) |
| `read` | Le um arquivo; `start`/`end` leem por partes; `lineNumbers:true` numera as linhas; leitura completa devolve `revision` |
| `readMany` | Le ate 20 arquivos/trechos em paralelo numa chamada so |
| `find` | Acha arquivos por nome (`*.lua`) |
| `search` | Busca simples de texto |
| `stat` | Tamanho e data |

### Leitura profunda

| Operacao | Para que serve |
|---|---|
| `summary` | Visao geral da pasta: linguagens, pastas maiores, arquivos maiores, manifestos (`package.json`, `.csproj`...), inicio do README |
| `outline` | Funcoes, classes, metodos e imports de um arquivo, com numero de linha. Entende JS/TS, Lua, Python, C#, Java, PHP, Go, Rust, C/C++ e Markdown |
| `grep` | Busca rapida e paralela: regex, palavra inteira, maiusculas, `context` (linhas ao redor), lista de globs (`*.js,*.ts`), `exclude`, `mode:"files"` para resposta enxuta. Respeita o `.gitignore` |
| `diff` | Compara um arquivo com um conteudo proposto, sem escrever |
| `history` | Lista as copias de seguranca de um arquivo |

Fluxo recomendado para projetos grandes: `summary` -> `outline` -> `read` so do trecho
necessario. Gasta uma fracao do contexto de ler tudo.

### Editar

| Operacao | Para que serve |
|---|---|
| `write` / `append` | Escreve o arquivo inteiro / adiciona no fim |
| `edit` | Troca um trecho exato por outro |
| `patch` | Varias edicoes atomicas no mesmo arquivo (`find`/`replace` **ou** por linhas `start`/`end`). Um backup, um diff |
| `replaceLines` | Troca um intervalo de linhas |
| `insert` | Insere antes de uma linha |
| `refactor` | Buscar-e-substituir em varios arquivos (regex com `$1`, palavra inteira). Mostra previa por padrao (`dryRun:true`) |
| `move` / `copy` | Move/renomeia ou copia. Nao sobrescreve sem `overwrite:true` |
| `mkdir` | Cria pasta |
| `remove` | Move para a lixeira (`backups/trash/`), nunca apaga de verdade |
| `restore` | Restaura uma copia de `history` sobre o arquivo |
| `prune` | Poda backups antigos |

Todas as edicoes avancadas aceitam:

- `dryRun:true`: so devolve o diff, nao toca no disco (roda sem pedir clique).
- `expectedRevision`: o `revision` do ultimo `read`. Se o arquivo mudou no meio
  tempo, a edicao e recusada (409) em vez de pisar na mudanca.

Detalhes que evitam dor de cabeca: fins de linha CRLF/LF sao preservados (uma
edicao com `\n` casa em arquivo CRLF), e `$&`/`$1` no texto novo nao sao
interpretados em edicoes literais.

### VS Code (`{"op":"vscode","action":"..."}`)

`workspace`, `document`, `diagnostics`, `tasks`, `runTask`, `extensions`,
`commands`, `command`, `edit` e, desde a versao 0.4:

| Acao | Para que serve |
|---|---|
| `symbols` | Simbolos de um arquivo pelo language server (mais preciso que `outline`) |
| `workspaceSymbols` | Procura simbolos no projeto inteiro |
| `definition` / `references` | Onde algo e definido / onde e usado |
| `hover` | Tipo e documentacao de um simbolo |
| `rename` | Renomeia um simbolo em todo o projeto (`dryRun` disponivel) |
| `applyEdits` | Edicoes em varios arquivos como uma transacao so |
| `selection` | Arquivo e trecho selecionado agora |
| `openFile` | Abre um arquivo (e uma linha) no editor |

`line` e `character` sao 1-based, como o editor mostra.

## Otimizacao

- Busca e leitura em paralelo, com orcamento de tempo e de arquivos.
- Pula `node_modules`, `.git`, builds, binarios e o que estiver no `.gitignore`.
- Resultados grandes sao gravados em `.runtime/` e o chat recebe so uma previa,
  evitando colar megabytes.
- Backups sao podados no boot: ficam os `maxBackupsPerFile` (padrao 20) mais
  novos de cada arquivo, e resultados temporarios com mais de
  `spoolRetentionDays` (padrao 3) dias saem sozinhos.

## Seguranca

- O servidor so escuta em `127.0.0.1` e rejeita `Host` estranho (DNS rebinding).
- Todo pedido exige o token (comparacao em tempo constante).
- Caminhos sao presos as pastas liberadas, inclusive contra `..` e symlinks/junctions.
- `config.json` e a pasta `ai/` do proprio bridge sao inacessiveis a qualquer operacao.
- Todo arquivo modificado ganha copia em `backups/` antes da mudanca.
- `addRoot`, `removeRoot` e `setAccess` so funcionam pelo popup. O modelo nao
  consegue ampliar a propria permissao.
- Para deixar so leitura: `"allowWrite": false` no `config.json`.

**Vale lembrar:** tudo que o ChatGPT ler vai para os servidores da OpenAI. Nao
libere pastas com senha, chave de API ou coisa pessoal. **Nunca publique o seu
`config.json`**: ele contem o token (ja esta no `.gitignore`).

## Configuracao (`config.json`)

| Campo | O que faz |
|---|---|
| `port` | Porta do servidor (padrao 4577) |
| `token` | Gerado sozinho na primeira execucao |
| `roots` | Pastas liberadas |
| `accessMode` | `scoped` (so as roots), `read_all` (le tudo) ou `full_access` |
| `allowWrite` | `false` deixa tudo somente leitura |
| `maxReadBytes` | Limite para leitura de arquivo inteiro |
| `backups` | `false` desliga as copias de seguranca |
| `maxBackupsPerFile` | Quantas copias manter por arquivo (`0` = nunca podar) |
| `spoolRetentionDays` | Dias de retencao dos resultados em `.runtime/` |
| `allowedOrigins` | Sites que podem falar com o servidor |
| `ai` | Modo API OpenAI sem navegador (opcional, com limites de gasto) |

## Se der problema

- **"Nao consegui falar com o servidor local"**: a janela do servidor fechou. Rode `node server.js` de novo.
- **"token invalido"**: copie o token da janela do servidor e salve de novo no popup.
- **"Extension context invalidated"**: voce recarregou a extensao com a aba do ChatGPT aberta. Aperte F5 na aba.
  Depois de mexer no codigo: primeiro recarregue a extensao, **depois** de F5 no ChatGPT.
- **O painel nao aparece**: confira se a extensao esta ligada em `chrome://extensions`. O painel so aparece em `chatgpt.com` e `chat.openai.com`.
- **"A porta 4577 ja esta ocupada"**: ja existe outro servidor aberto. Feche-o ou troque `port` (e ajuste no popup).
- **"config.json esta invalido"**: falta virgula ou aspas. O BOM do PowerShell e tolerado.
- **"nao consegui colar"**: o resultado foi para a area de transferencia. Clique na caixa de mensagem e aperte Ctrl+V.
- **O ChatGPT inventa em vez de ler**: ele nao recebeu as instrucoes. Confira em Personalizar o ChatGPT.

## Licenca

MIT. Veja [LICENSE](LICENSE).
