// No package manager, shell profiles or network required for file installation.
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const begin = '<!-- ghostexe68/skills:begin -->';
const end = '<!-- ghostexe68/skills:end -->';
const digest = input => createHash('sha256').update(input).digest('hex');
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });
const fail = s => { throw new Error(s); };
function expect(p, directory = false) {
  const s = stat(p);
  if (s && !(directory ? s.isDirectory() : s.isFile())) fail('Ссылка или неверный тип файла: ' + p);
  return s;
}
function read(p) {
  if (!expect(p)) return null;
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(p));
  if (text.includes('\0')) fail('Нужен текст UTF-8: ' + p);
  return text;
}
function treeHash(dir) {
  if (!expect(dir, true)) return null;
  const hash = createHash('sha256');
  function visit(folder, prefix) {
    for (const entry of fs.readdirSync(folder).sort()) {
      const path = join(folder, entry);
      const key = prefix + entry;
      const s = stat(path);
      if (s?.isDirectory()) {
        hash.update(JSON.stringify([key, 'dir']));
        visit(path, key + '/');
      } else if (s?.isFile()) {
        hash.update(JSON.stringify([key, digest(fs.readFileSync(path))]));
      } else fail('Пропущена небезопасная ссылка или специальный файл: ' + path);
    }
  }
  visit(dir, '');
  return hash.digest('hex');
}
function loadSkills() {
  const src = join(root, 'skills');
  expect(src, true);
  const items = fs.readdirSync(src).sort().map(name => {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) fail('Неверная папка навыка: ' + name);
    const from = join(src, name);
    const hash = treeHash(from);
    const md = read(join(from, 'SKILL.md')) || '';
    const fields = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md)?.[1] ?? '';
    const id = /^name:\s*["']?([a-z0-9-]+)["']?\s*$/m.exec(fields)?.[1];
    if (id !== name || !/^description:\s*\S/m.test(fields)) fail('Проверь name и description в ' + name + '/SKILL.md');
    for (const [, file] of md.matchAll(/\]\(((?:references|scripts|assets)\/[^)\s#]+)(?:#[^)]*)?\)/g)) {
      if (file.includes('..') || file.includes('\\') || !expect(join(from, file))) fail('Ошибка ссылки: ' + file);
    }
    return { name, from, hash };
  });
  if (!items.length) fail('Нет навыков для установки');
  return items;
}
function mergeRules(input, template, previous) {
  const eol = input.includes('\r\n') ? '\r\n' : '\n';
  const block = [begin, template.trim().replace(/\r?\n/g, eol), end].join(eol);
  const signature = text => digest(text.replaceAll('\r\n', '\n'));
  const a = input.indexOf(begin), b = input.indexOf(end);
  let next;
  if (a < 0 && b < 0) {
    const separator = input.replace(/^\uFEFF/, '') ? (input.endsWith('\n') ? eol : eol + eol) : '';
    next = input + separator + block + eol;
  } else {
    if (a < 0 || b < a || a !== input.lastIndexOf(begin) || b !== input.lastIndexOf(end)) {
      fail('Повреждены метки блока в глобальных инструкциях. Файл сохранён без изменений.');
    }
    const old = input.slice(a, b + end.length);
    if (signature(old) !== signature(block) && signature(old) !== previous) {
      fail('Обнаружены ручные правки блока ghostexe68/skills. Сохраняю их без замены.');
    }
    next = input.slice(0, a) + block + input.slice(b + end.length);
  }
  return { next, hash: signature(block) };
}
function plan(home, codex) {
  const base = join(home, '.agents');
  const target = join(base, 'skills');
  const state = join(base, 'ghostexe68-state');
  for (const dir of [base, target, codex, state]) expect(dir, true);
  const db = join(state, 'installed.json');
  const raw = read(db);
  const before = raw === null ? { version: 1, skills: {} } : JSON.parse(raw);
  if (before.version !== 1 || !before.skills || typeof before.skills !== 'object' || Array.isArray(before.skills)) {
    fail('Неизвестный формат ' + db);
  }
  const skills = loadSkills();
  const changes = [];
  const hashes = { ...before.skills };
  for (const { name, hash, from } of skills) {
    const path = join(target, name);
    const old = treeHash(path);
    if (old !== hash) {
      if (old !== null && old !== before.skills[name]) fail('Конфликт, папка сохранена без изменений: ' + path);
      changes.push({ path, from, old, hash });
    }
    hashes[name] = hash;
  }
  const template = read(join(root, 'codex-global.md'));
  if (!template?.trim()) fail('Отсутствуют правила codex-global.md');
  const override = join(codex, 'AGENTS.override.md');
  const path = read(override)?.trim() ? override : join(codex, 'AGENTS.md');
  const old = read(path);
  const { next, hash } = mergeRules(old ?? '', template, before.ruleHash);
  if (old !== next) changes.push({ path, old, text: next });
  const text = JSON.stringify({ version: 1, skills: hashes, ruleHash: hash }, null, 2) + '\n';
  if (raw !== text) changes.push({ path: db, old: raw, text });
  return { changes, target, skills, state, path };
}
function apply({ changes, state }) {
  fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  const lock = join(state, 'install.lock');
  if (stat(lock)) fail('Установка уже идёт или осталась блокировка: ' + lock);
  fs.mkdirSync(lock);
  const undo = [], temps = [];
  let backups;
  try {
    for (const change of changes) {
      const { path, from, old, hash, text } = change;
      fs.mkdirSync(dirname(path), { recursive: true });
      // Place staging and backups outside the skill discovery directory.
      const tmp = fs.mkdtempSync(join(from ? state : dirname(path), '.install-skills-'));
      temps.push(tmp);
      const staged = join(tmp, 'new');
      if (from) {
        fs.cpSync(from, staged, { recursive: true, force: false, errorOnExist: true });
        if (treeHash(staged) !== hash) fail('Изменился источник: ' + from);
      } else {
        fs.writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
      }
      if ((from ? treeHash(path) : read(path)) !== old) fail('Файл изменился во время установки: ' + path);
      const previous = join(tmp, 'old');
      if (old !== null) {
        if (!from && path.endsWith('.md')) {
          backups ??= fs.mkdtempSync(join(state, 'backup-'));
          fs.writeFileSync(join(backups, 'instructions.md'), old, { mode: 0o600, flag: 'wx' });
        }
        fs.renameSync(path, previous);
      }
      const record = { path, previous, replaced: false, existed: old !== null, staged };
      undo.push(record);
      fs.renameSync(staged, path);
      record.replaced = true;
      if (from ? treeHash(path) !== hash : read(path) !== text) fail('Ошибка сверки: ' + path);
    }
    if (backups) console.log('Копия прежних правил: ' + backups);
  } catch (error) {
    for (const r of undo.reverse()) {
      try {
        if (r.replaced) fs.renameSync(r.path, r.staged);
        if (r.existed) fs.renameSync(r.previous, r.path);
      } catch {
        temps.splice(temps.indexOf(dirname(r.previous)), 1);
        console.error('Не удалось завершить откат. Данные сохранены в ' + dirname(r.previous));
      }
    }
    throw error;
  } finally {
    for (const path of temps) {
      try { fs.rmSync(path, { recursive: true, force: true, maxRetries: 3 }); }
      catch { console.warn('Осталась временная папка: ' + path); }
    }
    fs.rmdirSync(lock);
  }
}
async function main() {
  const { values } = parseArgs({ options: {
    home: { type: 'string' }, 'dry-run': { type: 'boolean' }, check: { type: 'boolean' }, codex: { type: 'boolean' },
  }});
  if (values.home !== undefined && !isAbsolute(values.home)) fail('Для --home укажи абсолютный путь');
  if (values['dry-run'] && (values.check || values.codex)) fail('--dry-run требует отдельного запуска');
  if (values.home && values.codex) fail('--codex проверяет только текущий профиль');
  const home = values.home || (process.platform === 'win32' && process.env.USERPROFILE) || homedir();
  if (!isAbsolute(home)) fail('Не удалось определить домашний каталог пользователя');
  const codex = !values.home && process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(home, '.codex');
  const job = plan(home, codex);
  const names = job.skills.map(s => s.name);
  if (values['dry-run']) {
    console.log('План без записи:', job.changes.map(c => c.path));
    return;
  }
  if (job.changes.length && values.check) fail('Нужна установка или обновление: ' + job.changes.map(c => c.path).join(', '));
  if (job.changes.length) apply(job);
  if (plan(home, codex).changes.length) fail('Повторная проверка не пройдена');
  console.log('Файлы установлены и проверены: ' + names.join(', '));
  console.log('Навыки: ' + job.target + '\nИнструкции: ' + job.path);
  if (values.codex) {
    const { verifyCodex } = await import('./codex-check.mjs');
    await verifyCodex(names, job.target);
  }
  console.log('OK — ' + names.join(', '));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });
