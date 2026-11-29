'use strict';
/**
 * Operacoes avancadas do GPT Bridge: leitura profunda (outline, summary, grep),
 * edicao atomica (patch, replaceLines, insert, refactor, move, copy, restore)
 * e manutencao (pruneBackups).
 *
 * Tudo passa pelos mesmos guardioes do server.js (safeResolve, requireWrite,
 * backup, arquivos protegidos). Este modulo so recebe os helpers por injecao e
 * nunca toca no disco por conta propria sem passar por eles.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'psd', 'tga', 'dds', 'svgz',
  'mp3', 'wav', 'ogg', 'flac', 'mp4', 'mkv', 'avi', 'mov', 'webm',
  'zip', 'rar', '7z', 'gz', 'tar', 'jar', 'vsix', 'nupkg',
  'exe', 'dll', 'so', 'dylib', 'pdb', 'obj', 'o', 'class', 'bin', 'dat', 'pak',
  'ttf', 'otf', 'woff', 'woff2', 'pdf', 'rbxl', 'rbxm', 'fbx', 'blend', 'unity', 'asset',
]);

const MAX_TEXT_FILE = 2000000;
const CONCURRENCY = 16;

function createDeepOps(h) {
  const { safeResolve, requireWrite, backup, revisaoTexto, ehProtegido, HttpError, SKIP_DIRS, ops, nomeLivre, cfg, BACKUP_DIR } = h;

  // ---------------------------------------------------------------- utilidades

  function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function globToRe(glob) {
    return new RegExp('^' + escapeRe(glob).replace(/\\\*/g, '.*').replace(/\\\?/g, '.') + '$', 'i');
  }

  /** "*.js,*.ts" -> funcao(relPath, nome) */
  function buildMatcher(spec) {
    if (!spec) return null;
    const parts = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return null;
    const list = parts.map((g) => ({ re: globToRe(g), byPath: g.includes('/') }));
    return (rel, name) => list.some((m) => m.re.test(m.byPath ? rel : name));
  }

  /** .gitignore simplificado: nomes, diretorios, *.ext e caminhos relativos. */
  function readIgnore(base) {
    const rules = [];
    try {
      const text = fs.readFileSync(path.join(base, '.gitignore'), 'utf8');
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#') || line.startsWith('!')) continue;
        const dirOnly = line.endsWith('/');
        const clean = line.replace(/^\//, '').replace(/\/$/, '');
        if (!clean) continue;
        rules.push({ re: globToRe(clean), byPath: clean.includes('/'), dirOnly });
      }
    } catch {}
    return (rel, name, isDir) => rules.some((r) => (!r.dirOnly || isDir) && r.re.test(r.byPath ? rel : name));
  }

  function eolOf(text) {
    return text.includes('\r\n') ? '\r\n' : '\n';
  }

  function countOcc(text, needle) {
    return text.split(needle).length - 1;
  }

  async function pool(items, worker, limit = CONCURRENCY) {
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await worker(items[i], i);
      }
    });
    await Promise.all(runners);
  }

  /**
   * Coleta arquivos de texto abaixo de `base`, respeitando SKIP_DIRS,
   * .gitignore, extensoes binarias, tamanho e um orcamento de tempo/quantidade.
   */
  async function collectFiles(base, o = {}) {
    const include = buildMatcher(o.glob);
    const exclude = buildMatcher(o.exclude);
    const ignored = o.useGitignore === false ? () => false : readIgnore(base);
    const maxFiles = Math.min(Math.max(Number(o.maxFiles) || 5000, 1), 50000);
    const maxSize = o.maxFileBytes || MAX_TEXT_FILE;
    const deadline = Date.now() + Math.min(Math.max(Number(o.timeoutMs) || 10000, 1000), 60000);
    const files = [];
    let truncated = false;
    const stack = [{ dir: base, rel: '' }];

    while (stack.length) {
      if (files.length >= maxFiles || Date.now() > deadline) {
        truncated = true;
        break;
      }
      const { dir, rel } = stack.pop();
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const candidates = [];
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        if (ehProtegido(full)) continue;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name) || ignored(r, e.name, true)) continue;
          stack.push({ dir: full, rel: r });
          continue;
        }
        if (ignored(r, e.name, false)) continue;
        if (include && !include(r, e.name)) continue;
        if (exclude && exclude(r, e.name)) continue;
        const ext = path.extname(e.name).slice(1).toLowerCase();
        if (!o.allowBinary && BINARY_EXT.has(ext)) continue;
        candidates.push({ full, rel: r, name: e.name, ext });
      }
      await pool(candidates, async (c) => {
        try {
          c.size = (await fsp.stat(c.full)).size;
        } catch {
          c.size = -1;
        }
      });
      for (const c of candidates) {
        if (c.size < 0 || c.size > maxSize) continue;
        if (files.length >= maxFiles) {
          truncated = true;
          break;
        }
        files.push(c);
      }
    }
    return { files, truncated };
  }

  function buildSearchRegex({ query, regex, caseSensitive, wholeWord }) {
    if (typeof query !== 'string' || !query) throw new HttpError(400, 'query vazia');
    let src = regex ? query : escapeRe(query);
    if (wholeWord) src = '\\b(?:' + src + ')\\b';
    try {
      return new RegExp(src, caseSensitive ? 'g' : 'gi');
    } catch (e) {
      throw new HttpError(400, 'regex invalida: ' + e.message);
    }
  }

  // ---------------------------------------------------------------------- diff

  function unifiedDiff(a, b, ctx = 3, maxLines = 400) {
    if (a === b) return { changed: false, diff: '', truncated: false };
    const A = a.split(/\r?\n/);
    const B = b.split(/\r?\n/);
    let s = 0;
    while (s < A.length && s < B.length && A[s] === B[s]) s++;
    let ea = A.length;
    let eb = B.length;
    while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) {
      ea--;
      eb--;
    }
    const midA = A.slice(s, ea);
    const midB = B.slice(s, eb);
    const script = [];
    for (let i = 0; i < s; i++) script.push(['=', A[i]]);

    if (midA.length * midB.length <= 4000000) {
      const n = midA.length;
      const m = midB.length;
      const w = m + 1;
      const dp = new Uint32Array((n + 1) * w);
      for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
          dp[i * w + j] = midA[i] === midB[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (midA[i] === midB[j]) {
          script.push(['=', midA[i]]);
          i++;
          j++;
        } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
          script.push(['-', midA[i++]]);
        } else {
          script.push(['+', midB[j++]]);
        }
      }
      while (i < n) script.push(['-', midA[i++]]);
      while (j < m) script.push(['+', midB[j++]]);
    } else {
      midA.forEach((l) => script.push(['-', l]));
      midB.forEach((l) => script.push(['+', l]));
    }
    for (let i = ea; i < A.length; i++) script.push(['=', A[i]]);

    // Numera e agrupa em hunks com contexto.
    let oldNo = 1;
    let newNo = 1;
    const meta = script.map(([t, l]) => {
      const m = { t, l, o: oldNo, n: newNo };
      if (t !== '+') oldNo++;
      if (t !== '-') newNo++;
      return m;
    });
    const changedIdx = [];
    meta.forEach((m, i) => { if (m.t !== '=') changedIdx.push(i); });
    const out = [];
    let truncated = false;
    let k = 0;
    while (k < changedIdx.length) {
      let from = Math.max(0, changedIdx[k] - ctx);
      let to = Math.min(meta.length - 1, changedIdx[k] + ctx);
      while (k + 1 < changedIdx.length && changedIdx[k + 1] - ctx <= to + 1) {
        k++;
        to = Math.min(meta.length - 1, changedIdx[k] + ctx);
      }
      k++;
      const slice = meta.slice(from, to + 1);
      const oldCount = slice.filter((x) => x.t !== '+').length;
      const newCount = slice.filter((x) => x.t !== '-').length;
      out.push('@@ -' + slice[0].o + ',' + oldCount + ' +' + slice[0].n + ',' + newCount + ' @@');
      for (const x of slice) out.push((x.t === '=' ? ' ' : x.t) + x.l);
      if (out.length > maxLines) {
        truncated = true;
        break;
      }
    }
    return { changed: true, diff: out.slice(0, maxLines).join('\n'), truncated };
  }

  // ------------------------------------------------------------------ edicao

  async function loadForEdit(p, expectedRevision) {
    requireWrite();
    const file = safeResolve(p, { write: true });
    const original = await fsp.readFile(file, 'utf8').catch(() => {
      throw new HttpError(404, 'arquivo nao encontrado: ' + file);
    });
    const revision = revisaoTexto(original);
    if (expectedRevision && expectedRevision !== revision) {
      throw new HttpError(409, 'arquivo mudou desde a leitura (revision atual ' + revision + '); leia novamente antes de editar');
    }
    return { file, original, revision };
  }

  async function commit(file, original, updated, dryRun) {
    const d = unifiedDiff(original, updated);
    if (dryRun) return { path: file, dryRun: true, changed: d.changed, diff: d.diff, diffTruncated: d.truncated };
    if (!d.changed) return { path: file, changed: false, revision: revisaoTexto(original), nota: 'nada mudou' };
    const bak = await backup(file);
    await fsp.writeFile(file, updated, 'utf8');
    return {
      path: file,
      changed: true,
      backup: bak,
      revision: revisaoTexto(updated),
      diff: d.diff,
      diffTruncated: d.truncated,
    };
  }

  function applyFindEdit(text, e, idx) {
    if (!e || typeof e.find !== 'string' || !e.find) throw new HttpError(400, 'edits[' + idx + ']: find vazio');
    if (typeof e.replace !== 'string') throw new HttpError(400, 'edits[' + idx + ']: replace precisa ser string');
    let find = e.find;
    let replace = e.replace;
    let n = countOcc(text, find);
    // O modelo costuma mandar LF; o arquivo pode ser CRLF. Tenta de novo no formato do arquivo.
    if (n === 0 && text.includes('\r\n') && find.includes('\n') && !find.includes('\r\n')) {
      const crlfFind = find.replace(/\n/g, '\r\n');
      const c = countOcc(text, crlfFind);
      if (c > 0) {
        find = crlfFind;
        replace = replace.replace(/\r?\n/g, '\r\n');
        n = c;
      }
    }
    if (n === 0) throw new HttpError(422, 'edits[' + idx + ']: texto "find" nao encontrado');
    if (n > 1 && !e.all) throw new HttpError(422, 'edits[' + idx + ']: "find" aparece ' + n + ' vezes. Use all:true ou um trecho maior.');
    return e.all ? text.split(find).join(replace) : text.replace(find, () => replace);
  }

  /**
   * Cada linha guarda o proprio terminador, entao arquivos com CRLF e LF
   * misturados nao sao normalizados: so as linhas editadas mudam.
   * Linhas novas usam o terminador dominante do arquivo.
   */
  function splitLines(text) {
    const parts = text.split(/(\r?\n)/);
    const lines = [];
    let crlf = 0;
    let lf = 0;
    for (let i = 0; i < parts.length; i += 2) {
      const eol = parts[i + 1];
      if (eol === undefined && parts[i] === '') break; // texto terminava com quebra de linha
      lines.push({ text: parts[i], eol: eol === undefined ? '' : eol });
      if (eol === '\r\n') crlf++;
      else if (eol === '\n') lf++;
    }
    return { lines, dominant: crlf > lf ? '\r\n' : '\n' };
  }

  function joinLines(doc) {
    return doc.lines.map((l) => l.text + l.eol).join('');
  }

  function replacementLines(content) {
    if (content === '' || content == null) return [];
    return String(content).replace(/\r?\n$/, '').split(/\r?\n/);
  }

  function applyLineEdits(text, edits) {
    const doc = splitLines(text);
    const norm = edits.map((e, i) => {
      const start = Number(e.start);
      const end = e.end == null ? start : Number(e.end);
      if (!Number.isInteger(start) || start < 1) throw new HttpError(400, 'edits[' + i + ']: start invalido');
      if (!Number.isInteger(end) || end < start - 1) throw new HttpError(400, 'edits[' + i + ']: end invalido (use end = start-1 para inserir)');
      if (start > doc.lines.length + 1 || end > doc.lines.length) {
        throw new HttpError(422, 'edits[' + i + ']: fora do arquivo (' + doc.lines.length + ' linhas)');
      }
      if (typeof e.replace !== 'string') throw new HttpError(400, 'edits[' + i + ']: replace precisa ser string');
      return { start, end, lines: replacementLines(e.replace), i };
    });
    norm.sort((a, b) => b.start - a.start || b.end - a.end);
    for (let k = 1; k < norm.length; k++) {
      if (norm[k].end >= norm[k - 1].start && norm[k].end >= norm[k].start) {
        throw new HttpError(422, 'edits[' + norm[k].i + '] e edits[' + norm[k - 1].i + '] se sobrepoem');
      }
    }
    for (const e of norm) {
      const removed = doc.lines.slice(e.start - 1, e.end);
      const lastRemovedEol = removed.length ? removed[removed.length - 1].eol : '';
      const fresh = e.lines.map((t, idx) => {
        const isLast = idx === e.lines.length - 1;
        // A ultima linha nova herda o "sem quebra no fim do arquivo" da linha que ela substitui.
        return { text: t, eol: isLast && removed.length ? lastRemovedEol : doc.dominant };
      });
      // Inserir no fim de um arquivo sem quebra final: a antiga ultima linha precisa de uma.
      if (!removed.length && e.start - 1 === doc.lines.length && doc.lines.length) {
        const prev = doc.lines[doc.lines.length - 1];
        if (prev.eol === '') prev.eol = doc.dominant;
      }
      doc.lines.splice(e.start - 1, e.end - e.start + 1, ...fresh);
    }
    return joinLines(doc);
  }

  // -------------------------------------------------------------------- outline

  const KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'else', 'do', 'try', 'with', 'new', 'await', 'typeof']);

  const OUTLINE_RULES = {
    js: [
      [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([\w$]+)/, 'function'],
      [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([\w$]+)/, 'class'],
      [/^\s*(?:export\s+)?interface\s+([\w$]+)/, 'interface'],
      [/^\s*(?:export\s+)?type\s+([\w$]+)\s*(?:<[^=]*>)?\s*=/, 'type'],
      [/^\s*(?:export\s+)?(?:const\s+)?enum\s+([\w$]+)/, 'enum'],
      [/^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[\w$]+\s*=>)/, 'function'],
      [/^\s{2,}(?:(?:public|private|protected|static|readonly|async|get|set)\s+)*([\w$]+)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, 'method'],
    ],
    lua: [
      [/^\s*(?:local\s+)?function\s+([\w.:]+)\s*\(/, 'function'],
      [/^\s*(?:local\s+)?([\w.]+)\s*=\s*function\s*\(/, 'function'],
    ],
    py: [
      [/^\s*(?:async\s+)?def\s+(\w+)/, 'function'],
      [/^\s*class\s+(\w+)/, 'class'],
    ],
    cs: [
      [/^\s*(?:(?:public|private|protected|internal|static|abstract|sealed|partial|readonly|unsafe)\s+)*(class|interface|struct|enum|record)\s+(\w+)/, null],
      [/^\s*(?:(?:public|private|protected|internal|static|virtual|override|async|abstract|sealed|extern)\s+)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*$/, 'method'],
    ],
    java: [
      [/^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*(class|interface|enum|record)\s+(\w+)/, null],
      [/^\s*(?:(?:public|private|protected|static|final|abstract|synchronized)\s+)+[\w<>\[\],.?\s]+?\s+(\w+)\s*\([^;]*$/, 'method'],
    ],
    php: [
      [/^\s*(?:(?:abstract|final)\s+)?(class|interface|trait)\s+(\w+)/, null],
      [/^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?(\w+)/, 'function'],
    ],
    go: [
      [/^func\s+(?:\([^)]*\)\s*)?(\w+)/, 'function'],
      [/^type\s+(\w+)\s+(struct|interface)/, null],
    ],
    rs: [
      [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/, 'function'],
      [/^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait|impl|mod)\s+(\w+)/, null],
    ],
    c: [
      [/^(?:static\s+|inline\s+|extern\s+)*[\w:<>*&\s]+?\s+[*&]*(\w+)\s*\([^;]*\)\s*(?:const\s*)?\{?\s*$/, 'function'],
      [/^\s*(?:typedef\s+)?(class|struct|enum|namespace)\s+(\w+)/, null],
    ],
    md: [[/^(#{1,6})\s+(.+?)\s*#*$/, null]],
  };
  const EXT_LANG = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', vue: 'js', svelte: 'js',
    lua: 'lua', luau: 'lua', py: 'py', cs: 'cs', razor: 'cs', java: 'java', kt: 'java', php: 'php',
    go: 'go', rs: 'rs', c: 'c', h: 'c', cpp: 'c', hpp: 'c', cc: 'c', md: 'md',
  };
  const IMPORT_RULES = {
    js: /^\s*(?:import\s.+?from\s+['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|.*\brequire\(\s*['"]([^'"]+)['"]\s*\))/,
    lua: /\brequire\s*\(?\s*([^\s)]+)/,
    py: /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/,
    cs: /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/,
    java: /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/,
    php: /^\s*(?:use\s+([\w\\]+)|(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"])/,
    go: /^\s*(?:import\s+)?"([^"]+)"\s*$/,
    rs: /^\s*use\s+([\w:]+)/,
    c: /^\s*#\s*include\s+[<"]([^>"]+)[>"]/,
  };

  function outlineOf(text, ext) {
    const lang = EXT_LANG[ext] || 'js';
    const rules = OUTLINE_RULES[lang] || OUTLINE_RULES.js;
    const importRe = IMPORT_RULES[lang];
    const lines = text.split(/\r?\n/);
    const symbols = [];
    const imports = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 400) continue;
      if (importRe) {
        const im = importRe.exec(line);
        if (im) {
          const target = im.slice(1).find(Boolean);
          if (target) imports.push({ line: i + 1, target });
        }
      }
      for (const [re, kind] of rules) {
        const m = re.exec(line);
        if (!m) continue;
        let name;
        let k = kind;
        if (lang === 'md') {
          k = 'h' + m[1].length;
          name = m[2];
        } else if (kind === null) {
          k = m[1] === 'struct' || m[1] === 'interface' || m[1] === 'enum' || m[1] === 'trait' || m[1] === 'impl' || m[1] === 'mod' || m[1] === 'class' || m[1] === 'record' || m[1] === 'namespace' ? m[1] : 'type';
          name = m[2] || m[1];
          if (lang === 'go') {
            name = m[1];
            k = m[2];
          }
        } else {
          name = m[1];
        }
        if (!name || KW.has(name)) continue;
        symbols.push({ line: i + 1, kind: k, name, indent: line.match(/^\s*/)[0].replace(/\t/g, '  ').length });
        break;
      }
    }
    // Fim aproximado de cada simbolo: ate a linha anterior ao proximo de indentacao <=.
    for (let s = 0; s < symbols.length; s++) {
      let end = lines.length;
      for (let t = s + 1; t < symbols.length; t++) {
        if (symbols[t].indent <= symbols[s].indent) {
          end = symbols[t].line - 1;
          break;
        }
      }
      symbols[s].endApprox = end;
    }
    return { language: lang, lines: lines.length, symbols, imports };
  }

  // ------------------------------------------------------------------ operacoes

  const MANIFESTS = /^(package\.json|composer\.json|Cargo\.toml|go\.mod|pyproject\.toml|requirements\.txt|pom\.xml|build\.gradle|.*\.csproj|.*\.sln|default\.project\.json|mod\.info|workshop\.txt|Makefile|Dockerfile|docker-compose\.ya?ml|tsconfig\.json|vite\.config\.\w+|README(\.\w+)?)$/i;

  const deep = {
    /** Mapa de simbolos de um arquivo: ler a estrutura sem ler o arquivo todo. */
    async outline({ path: p, kinds }) {
      const file = safeResolve(p);
      const st = await fsp.stat(file).catch(() => {
        throw new HttpError(404, 'arquivo nao encontrado: ' + file);
      });
      if (st.isDirectory()) throw new HttpError(400, 'outline precisa de um arquivo');
      if (st.size > 5000000) throw new HttpError(413, 'arquivo grande demais para outline');
      const text = await fsp.readFile(file, 'utf8');
      const ext = path.extname(file).slice(1).toLowerCase();
      const o = outlineOf(text, ext);
      const filter = Array.isArray(kinds) && kinds.length ? new Set(kinds) : null;
      return {
        path: file,
        language: o.language,
        lines: o.lines,
        revision: revisaoTexto(text),
        count: o.symbols.length,
        symbols: filter ? o.symbols.filter((s) => filter.has(s.kind)) : o.symbols,
        imports: o.imports,
      };
    },

    /** Visao geral de uma pasta: linguagens, maiores arquivos, manifestos, README. */
    async summary({ path: p = '.', top = 15, maxFiles = 20000 }) {
      const base = safeResolve(p);
      const { files, truncated } = await collectFiles(base, { maxFiles, allowBinary: true, maxFileBytes: Number.MAX_SAFE_INTEGER, timeoutMs: 15000 });
      const byExt = {};
      let totalBytes = 0;
      for (const f of files) {
        const k = f.ext || '(sem extensao)';
        const e = byExt[k] || (byExt[k] = { files: 0, bytes: 0 });
        e.files++;
        e.bytes += f.size;
        totalBytes += f.size;
      }
      const topDirs = {};
      for (const f of files) {
        const d = f.rel.includes('/') ? f.rel.split('/')[0] : '.';
        const e = topDirs[d] || (topDirs[d] = { files: 0, bytes: 0 });
        e.files++;
        e.bytes += f.size;
      }
      const sortedExt = Object.entries(byExt).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 20)
        .map(([ext, v]) => ({ ext, ...v }));
      const sortedDirs = Object.entries(topDirs).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 20)
        .map(([dir, v]) => ({ dir, ...v }));
      const largest = [...files].sort((a, b) => b.size - a.size).slice(0, Math.min(Number(top) || 15, 50))
        .map((f) => ({ path: f.rel, size: f.size }));
      const manifests = files.filter((f) => MANIFESTS.test(f.name) && f.rel.split('/').length <= 3).slice(0, 30).map((f) => f.rel);
      let readme = null;
      const readmeFile = files.find((f) => /^readme(\.\w+)?$/i.test(f.name) && !f.rel.includes('/'));
      if (readmeFile) {
        try {
          readme = (await fsp.readFile(readmeFile.full, 'utf8')).split(/\r?\n/).slice(0, 25).join('\n');
        } catch {}
      }
      return {
        base,
        files: files.length,
        totalBytes,
        truncated,
        languages: sortedExt,
        topFolders: sortedDirs,
        largest,
        manifests,
        readmeHead: readme,
      };
    },

    /**
     * Busca rapida e rica: contexto, palavra inteira, case, exclusoes, paralela,
     * respeita .gitignore. `mode:"files"` devolve so os arquivos (resposta enxuta).
     */
    async grep({
      query, path: p = '.', glob, exclude, regex = false, caseSensitive = false, wholeWord = false,
      context = 0, maxResults = 100, maxFiles = 8000, timeoutMs = 10000, mode = 'lines', useGitignore = true,
    }) {
      const base = safeResolve(p);
      const re = buildSearchRegex({ query, regex, caseSensitive, wholeWord });
      const ctx = Math.min(Math.max(Number(context) || 0, 0), 10);
      const cap = Math.min(Math.max(Number(maxResults) || 100, 1), 1000);
      const startedAt = Date.now();
      const deadline = startedAt + Math.min(Math.max(Number(timeoutMs) || 10000, 1000), 60000);
      const { files, truncated: listTruncated } = await collectFiles(base, { glob, exclude, maxFiles, timeoutMs, useGitignore });
      const perFile = new Map();
      let total = 0;
      let stop = false;
      let timedOut = false;

      await pool(files, async (f) => {
        if (stop) return;
        if (Date.now() > deadline) {
          timedOut = true;
          stop = true;
          return;
        }
        let text;
        try {
          text = await fsp.readFile(f.full, 'utf8');
        } catch {
          return;
        }
        if (text.indexOf('\u0000') !== -1) return;
        const lines = text.split(/\r?\n/);
        const hits = [];
        for (let i = 0; i < lines.length; i++) {
          re.lastIndex = 0;
          if (!re.test(lines[i])) continue;
          const hit = { line: i + 1, text: lines[i].trim().slice(0, 300) };
          if (ctx) {
            hit.before = lines.slice(Math.max(0, i - ctx), i).map((l) => l.slice(0, 300));
            hit.after = lines.slice(i + 1, i + 1 + ctx).map((l) => l.slice(0, 300));
          }
          hits.push(hit);
          if (total + hits.length >= cap) {
            stop = true;
            break;
          }
        }
        if (hits.length) {
          total += hits.length;
          perFile.set(f.rel, hits);
        }
      });

      const results = [...perFile.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      const common = {
        base,
        matches: total,
        filesWithMatches: results.length,
        scannedFiles: files.length,
        truncated: listTruncated || timedOut || total >= cap,
        elapsedMs: Date.now() - startedAt,
      };
      if (mode === 'files') {
        return { ...common, files: results.map(([file, hits]) => ({ file, count: hits.length })) };
      }
      return { ...common, results: results.map(([file, hits]) => ({ file, hits })) };
    },

    /** Varias edicoes atomicas no mesmo arquivo (find/replace OU por linhas). Um backup, um diff. */
    async patch({ path: p, edits, expectedRevision, dryRun = false }) {
      if (!Array.isArray(edits) || !edits.length) throw new HttpError(400, 'edits precisa ser uma lista nao vazia');
      if (edits.length > 100) throw new HttpError(400, 'maximo de 100 edicoes por patch');
      const { file, original } = await loadForEdit(p, expectedRevision);
      const lineBased = edits.filter((e) => e && e.start != null).length;
      let updated;
      if (lineBased && lineBased !== edits.length) {
        throw new HttpError(400, 'nao misture edicoes por linha (start/end) com find/replace no mesmo patch');
      }
      if (lineBased) {
        updated = applyLineEdits(original, edits);
      } else {
        updated = original;
        edits.forEach((e, i) => { updated = applyFindEdit(updated, e, i); });
      }
      const r = await commit(file, original, updated, dryRun);
      return { ...r, edits: edits.length };
    },

    /** Troca um intervalo de linhas (inclusivo) por novo conteudo. Preserva CRLF. */
    async replaceLines({ path: p, start, end, content, expectedRevision, dryRun = false }) {
      const { file, original } = await loadForEdit(p, expectedRevision);
      const updated = applyLineEdits(original, [{ start, end, replace: content == null ? '' : content }]);
      return commit(file, original, updated, dryRun);
    },

    /** Insere conteudo ANTES da linha `line` (use lines+1 para anexar no fim). */
    async insert({ path: p, line, content, expectedRevision, dryRun = false }) {
      if (typeof content !== 'string') throw new HttpError(400, 'content precisa ser string');
      const { file, original } = await loadForEdit(p, expectedRevision);
      const at = Number(line);
      if (!Number.isInteger(at) || at < 1) throw new HttpError(400, 'line invalido');
      const updated = applyLineEdits(original, [{ start: at, end: at - 1, replace: content }]);
      return commit(file, original, updated, dryRun);
    },

    /** Compara o arquivo atual com um conteudo proposto, sem escrever nada. */
    async diff({ path: p, content }) {
      if (typeof content !== 'string') throw new HttpError(400, 'content precisa ser string');
      const file = safeResolve(p);
      const original = await fsp.readFile(file, 'utf8').catch(() => '');
      return { path: file, ...unifiedDiff(original, content) };
    },

    /** Buscar-e-substituir em varios arquivos. dryRun e o padrao: mostra antes de tocar. */
    async refactor({
      query, replace, path: p = '.', glob, exclude, regex = false, caseSensitive = true, wholeWord = false,
      dryRun = true, maxFiles = 5000, maxChangedFiles = 200,
    }) {
      if (typeof replace !== 'string') throw new HttpError(400, 'replace precisa ser string');
      if (!dryRun) requireWrite();
      const base = safeResolve(p, { write: !dryRun });
      const re = buildSearchRegex({ query, regex, caseSensitive, wholeWord });
      const { files, truncated } = await collectFiles(base, { glob, exclude, maxFiles });
      const changed = [];
      await pool(files, async (f) => {
        let text;
        try {
          text = await fsp.readFile(f.full, 'utf8');
        } catch {
          return;
        }
        if (text.indexOf('\u0000') !== -1) return;
        let count = 0;
        re.lastIndex = 0;
        const updated = text.replace(re, (...m) => {
          count++;
          if (regex) {
            // suporta $1, $2... e $& como no String.replace
            return replace.replace(/\$(\d+|&)/g, (_, g) => (g === '&' ? m[0] : (typeof m[Number(g)] === 'string' && Number(g) < m.length - 2 ? m[Number(g)] : '')));
          }
          return replace;
        });
        if (count) changed.push({ f, count, text, updated });
      });
      changed.sort((a, b) => a.f.rel.localeCompare(b.f.rel));
      if (!dryRun && changed.length > Math.min(Number(maxChangedFiles) || 200, 1000)) {
        throw new HttpError(422, 'afetaria ' + changed.length + ' arquivos (limite ' + maxChangedFiles + '). Rode com dryRun:true e restrinja path/glob.');
      }
      const report = [];
      for (const c of changed) {
        const entry = { file: c.f.rel, replacements: c.count };
        if (dryRun) {
          const d = unifiedDiff(c.text, c.updated, 1, 40);
          entry.preview = d.diff;
        } else {
          entry.backup = await backup(c.f.full);
          await fsp.writeFile(c.f.full, c.updated, 'utf8');
        }
        report.push(entry);
      }
      return {
        base,
        dryRun: !!dryRun,
        files: report.length,
        replacements: report.reduce((s, r) => s + r.replacements, 0),
        scannedFiles: files.length,
        truncated,
        changes: report,
        nota: dryRun ? 'nada foi alterado; rode de novo com dryRun:false para aplicar' : 'aplicado; cada arquivo tem copia em backups/',
      };
    },

    /** Move/renomeia. Nunca sobrescreve sem overwrite:true (e entao faz backup). */
    async move({ from, to, overwrite = false }) {
      requireWrite();
      const src = safeResolve(from, { write: true });
      const dst = safeResolve(to, { write: true });
      if (!fs.existsSync(src)) throw new HttpError(404, 'origem nao encontrada: ' + src);
      if (fs.existsSync(dst)) {
        if (!overwrite) throw new HttpError(409, 'destino ja existe: ' + dst + ' (use overwrite:true)');
        if (fs.statSync(dst).isDirectory()) throw new HttpError(409, 'destino e uma pasta; nao sobrescrevo pastas');
        await backup(dst);
      }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      try {
        await fsp.rename(src, dst);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.cp(src, dst, { recursive: true });
        await fsp.rm(src, { recursive: true, force: true });
      }
      return { from: src, to: dst, moved: true };
    },

    async copy({ from, to, overwrite = false }) {
      requireWrite();
      const src = safeResolve(from);
      const dst = safeResolve(to, { write: true });
      if (!fs.existsSync(src)) throw new HttpError(404, 'origem nao encontrada: ' + src);
      if (fs.existsSync(dst)) {
        if (!overwrite) throw new HttpError(409, 'destino ja existe: ' + dst + ' (use overwrite:true)');
        if (fs.statSync(dst).isDirectory()) throw new HttpError(409, 'destino e uma pasta; nao sobrescrevo pastas');
        await backup(dst);
      }
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.cp(src, dst, { recursive: true });
      return { from: src, to: dst, copied: true };
    },

    /** Lista as copias de seguranca de um arquivo (mais novas primeiro). */
    async history({ path: p, limit = 30 }) {
      const base = path.basename(safeResolve(p));
      let names = [];
      try {
        names = await fsp.readdir(BACKUP_DIR);
      } catch {}
      const mine = names
        .filter((n) => n.replace(/^[\dT-]+Z__(?:\d+__)?/, '') === base)
        .sort()
        .reverse()
        .slice(0, Math.min(Number(limit) || 30, 200));
      const list = [];
      for (const n of mine) {
        const full = path.join(BACKUP_DIR, n);
        try {
          const st = await fsp.stat(full);
          list.push({ backup: full, size: st.size, at: n.slice(0, 24).replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, '$1:$2:$3.$4Z') });
        } catch {}
      }
      return { file: base, count: list.length, backups: list };
    },

    /** Restaura uma copia de backups/ sobre um arquivo (o estado atual tambem ganha backup). */
    async restore({ backup: bak, path: p, dryRun = false }) {
      requireWrite();
      const src = path.resolve(String(bak || ''));
      const root = path.resolve(BACKUP_DIR) + path.sep;
      const cmp = process.platform === 'win32' ? (s) => s.toLowerCase() : (s) => s;
      if (!cmp(src).startsWith(cmp(root))) throw new HttpError(403, 'backup precisa estar dentro de backups/');
      const target = safeResolve(p, { write: true });
      const content = await fsp.readFile(src, 'utf8').catch(() => {
        throw new HttpError(404, 'backup nao encontrado: ' + src);
      });
      const current = await fsp.readFile(target, 'utf8').catch(() => '');
      return commit(target, current, content, dryRun);
    },

    /** Faxina: poda backups antigos (mantem os N mais novos por arquivo) e resultados spoolados velhos. */
    async prune({ keep, spoolDays } = {}) {
      return deep.pruneNow({ keep, spoolDays });
    },
  };

  /** Chamada tambem no boot do servidor. */
  deep.pruneNow = async function pruneNow({ keep, spoolDays } = {}) {
    const keepN = keep != null ? Number(keep) : Number(cfg.maxBackupsPerFile != null ? cfg.maxBackupsPerFile : 20);
    const days = spoolDays != null ? Number(spoolDays) : Number(cfg.spoolRetentionDays != null ? cfg.spoolRetentionDays : 3);
    const out = { backupsRemoved: 0, spoolRemoved: 0, keep: keepN, spoolDays: days };

    if (Number.isFinite(keepN) && keepN > 0) {
      let names = [];
      try {
        names = (await fsp.readdir(BACKUP_DIR, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
      } catch {}
      const groups = new Map();
      for (const n of names) {
        const base = n.replace(/^[\dT-]+Z__(?:\d+__)?/, '');
        if (!groups.has(base)) groups.set(base, []);
        groups.get(base).push(n);
      }
      for (const list of groups.values()) {
        list.sort().reverse();
        for (const old of list.slice(keepN)) {
          try {
            await fsp.unlink(path.join(BACKUP_DIR, old));
            out.backupsRemoved++;
          } catch {}
        }
      }
    }

    if (Number.isFinite(days) && days > 0) {
      const limit = Date.now() - days * 86400000;
      for (const sub of ['responses', 'results']) {
        const dir = path.join(path.dirname(BACKUP_DIR), '.runtime', sub);
        let names = [];
        try {
          names = await fsp.readdir(dir);
        } catch {}
        for (const n of names) {
          try {
            const full = path.join(dir, n);
            if ((await fsp.stat(full)).mtimeMs < limit) {
              await fsp.unlink(full);
              out.spoolRemoved++;
            }
          } catch {}
        }
      }
    }
    return out;
  };

  return deep;
}

module.exports = { createDeepOps };
