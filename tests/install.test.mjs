import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const name = 'design-by-metaphor';

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().map(relative => {
    const path = join(dir, relative);
    return [relative, statSync(path).isDirectory() ? null : readFileSync(path)];
  });
}

// This function runs only in a disposable child process via --require.
function simulateWindows(require, fault) {
  const fs = require('node:fs');
  const { basename, dirname, join } = require('node:path');
  for (const method of ['cpSync', 'mkdirSync', 'renameSync', 'writeFileSync', 'copyFileSync']) {
    const original = fs[method];
    fs[method] = function (...args) {
      const dest = ['mkdirSync', 'writeFileSync'].includes(method) ? args[0] : args[1];
      if (typeof dest !== 'string') return original(...args);
      const parent = dirname(dest);
      const deny = code => {
        throw Object.assign(new Error(code + ", Access is denied. '" + dest + "'"),
          { code, path: dest, syscall: method });
      };
      if (fault === 'copy' && method === 'cpSync' && fs.statSync(args[0]).isDirectory()) deny('EIO');
      if ((fault === 'rename' || fault === 'locked-target') && method === 'renameSync' &&
          fs.statSync(args[0]).isDirectory()) {
        deny(basename(dirname(args[0])) === 'skills' ? 'EPERM' : 'EACCES');
      }
      if (fault === 'staging' && basename(dest) === 'new' &&
          basename(parent).startsWith('.install-skills-') &&
          basename(dirname(parent)) === 'ghostexe68-state') deny('EIO');
      if (basename(dest) === 'zz-locked.md' && (fault === 'locked-file' ||
          (fault === 'locked-target' && dest.includes(join('.agents', 'skills'))))) deny('EACCES');
      return original(...args);
    };
  }
  require('node:module').syncBuiltinESMExports();
}

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'codex-install-'));
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(temp, 'Копия проекта');
  const home = join(temp, 'Дом пользователя');
  const fallback = join(temp, 'Дом по умолчанию');
  for (const dir of [project, home, fallback]) mkdirSync(dir);
  for (const dir of ['scripts', 'skills']) {
    for (const [path, content] of snapshot(join(root, dir))) {
      const dest = join(project, dir, path);
      if (content === null) mkdirSync(dest, { recursive: true });
      else write(dest, content);
    }
  }
  write(join(project, 'codex-global.md'), readFileSync(join(root, 'codex-global.md')));

  const env = { ...process.env, HOME: fallback, USERPROFILE: fallback };
  delete env.CODEX_HOME;

  function run(args = [], success = true, fault) {
    const nodeArgs = [];
    if (fault) {
      const preload = join(temp, 'win-fault.cjs');
      write(preload, `(${simulateWindows})(require, ${JSON.stringify(fault)})`);
      nodeArgs.push('--require', preload);
    }
    const result = spawnSync(process.execPath, [...nodeArgs, 'scripts/install.mjs', ...args], {
      cwd: project, env, encoding: 'utf8', timeout: 15_000,
    });
    if (result.error) throw result.error;
    const output = [result.stdout, result.stderr].join('\n');
    assert.equal(result.signal, null, output);
    if (success) assert.equal(result.status, 0, output);
    else assert.notEqual(result.status, 0, output);
    return output;
  }

  function install(args = [], success = true, fault) {
    const output = run([...args, '--home', home], success, fault);
    assert.deepEqual(readdirSync(fallback), [], 'Параметр --home должен иметь приоритет');
    return output;
  }

  return {
    project, home, fallback, run, install,
    agents: join(home, '.codex', 'AGENTS.md'),
    skills: join(home, '.agents', 'skills'),
  };
}

test('--dry-run и --check не записывают файлы в чистый домашний каталог', t => {
  const { home, install } = fixture(t);
  install(['--dry-run']);
  assert.deepEqual(readdirSync(home), []);
  install(['--check'], false);
  assert.deepEqual(readdirSync(home), []);
});

test('чистая установка копирует все файлы навыков и добавляет глобальную инструкцию', t => {
  const { project, home, agents, skills, install } = fixture(t);
  const source = join(project, 'skills');
  const files = snapshot(source).filter(([path, content]) => content !== null && dirname(path) !== '.');
  assert.ok(files.some(([path]) => path === join(name, 'SKILL.md')));
  for (const dir of ['references', 'scripts']) {
    assert.ok(files.some(([path]) => dirname(path) === join(name, dir)), dir);
  }
  const instruction = readFileSync(join(project, 'codex-global.md'), 'utf8').replaceAll('\r\n', '\n').trim();
  assert.ok(instruction.includes('$design-by-metaphor'));

  install();
  for (const [path, content] of files) {
    assert.deepEqual(readFileSync(join(skills, path)), content, path);
  }
  const installed = readFileSync(agents, 'utf8').replaceAll('\r\n', '\n');
  assert.equal(installed.split(instruction).length, 2);

  const before = snapshot(home);
  install(['--check']);
  assert.deepEqual(snapshot(home), before);
});

test('повторная установка сохраняет правила, конфигурацию и сторонний навык', t => {
  const { home, agents, skills, install } = fixture(t);
  const previous = '# Мои правила\n\nОтвечай по-русски.';
  const config = join(home, '.codex', 'config.toml');
  const other = join(skills, 'local-only', 'SKILL.md');
  write(agents, previous);
  write(config, 'model = "local"\n');
  write(other, '# Локальный навык\n');

  install();
  const first = readFileSync(agents, 'utf8');
  assert.ok(first.includes(previous));
  assert.ok(first.includes('$design-by-metaphor'));
  install();
  const state = join(home, '.agents', 'ghostexe68-state');
  const copies = readdirSync(state).filter(entry => entry.startsWith('backup-'));
  assert.equal(copies.length, 1);
  assert.equal(readFileSync(join(state, copies[0], 'instructions.md'), 'utf8'), previous);
  assert.equal(readFileSync(agents, 'utf8'), first);
  assert.equal(readFileSync(config, 'utf8'), 'model = "local"\n');
  assert.equal(readFileSync(other, 'utf8'), '# Локальный навык\n');
  install(['--check']);

  write(agents, previous);
  install(['--check'], false);
  assert.equal(readFileSync(agents, 'utf8'), previous);
});

test('установщик оставляет чужой одноимённый навык без изменений', t => {
  const { skills, install } = fixture(t);
  const conflict = join(skills, name);
  write(join(conflict, 'SKILL.md'), `---\nname: ${name}\ndescription: Local skill\n---\n# Мой вариант\n`);
  write(join(conflict, 'notes.txt'), 'Личные заметки');
  const before = snapshot(conflict);
  install([], false);
  assert.deepEqual(snapshot(conflict), before);
});

test('--check обнаруживает локальные правки, повторная установка не затирает их', t => {
  const { skills, install } = fixture(t);
  install();
  const dir = join(skills, name);
  const file = join(dir, 'SKILL.md');
  write(file, readFileSync(file, 'utf8') + '\nЛокальные изменения.\n');
  const before = snapshot(dir);
  install(['--check'], false);
  assert.deepEqual(snapshot(dir), before);
  install([], false);
  assert.deepEqual(snapshot(dir), before);
});

test('без --home используется домашний каталог из окружения', t => {
  const { fallback, run } = fixture(t);
  run();
  assert.ok(readFileSync(join(fallback, '.codex', 'AGENTS.md'), 'utf8').includes('$design-by-metaphor'));
  assert.ok(statSync(join(fallback, '.agents', 'skills', name, 'SKILL.md')).isFile());
  run(['--check']);
});

test('новые скиллы и изменения управляемых файлов можно поставить за один запуск', t => {
  const { install, skills, project, agents } = fixture(t);
  install();
  const source = join(project, 'skills', name, 'SKILL.md');
  write(source, readFileSync(source, 'utf8') + '\nВторая редакция.\n');
  const extra = 'print-shop';
  write(join(project, 'skills', extra, 'SKILL.md'), '---\nname: print-shop\ndescription: Print shop\n---\n');
  const template = join(project, 'codex-global.md');
  write(template, readFileSync(template, 'utf8') + '\nДля печати применяй $print-shop.\n');
  install(['--check'], false);
  assert.equal(readdirSync(skills).includes(extra), false);
  install();
  assert.deepEqual(readFileSync(join(skills, name, 'SKILL.md')), readFileSync(source));
  assert.ok(statSync(join(skills, extra, 'SKILL.md')).isFile());
  assert.equal(readFileSync(agents, 'utf8').split('$print-shop').length, 2);
  install(['--check']);
});

test('AGENTS.override.md имеет приоритет, BOM и CRLF сохранены', t => {
  const { install, agents } = fixture(t);
  const custom = join(dirname(agents), 'AGENTS.override.md');
  const original = '\uFEFF# Личное\r\n\r\nМои правила.\r\n';
  write(agents, 'Прежний документ');
  write(custom, original);
  install();
  install();
  const text = readFileSync(custom, 'utf8');
  assert.ok(text.startsWith(original));
  assert.ok(!text.replaceAll('\r\n', '').includes('\n'));
  assert.equal(text.split('$design-by-metaphor').length, 2);
  assert.equal(readFileSync(agents, 'utf8'), 'Прежний документ');
});

test('правка внутри блока блокирует обновление всего набора до записи', t => {
  const { install, agents, project, home } = fixture(t);
  install();
  write(agents, readFileSync(agents, 'utf8').replace('$design-by-metaphor', 'Моя версия'));
  write(join(project, 'skills', name, 'references', 'extra.md'), 'Новая версия');
  const before = snapshot(home);
  install([], false);
  assert.deepEqual(snapshot(home), before);
});

test('отсутствующий ресурс или неверный идентификатор останавливают установку', t => {
  const { install, project, home } = fixture(t);
  const file = join(project, 'skills', name, 'SKILL.md');
  const md = readFileSync(file, 'utf8');
  write(file, md + '\n[Инструкция](references/missing.md)\n');
  install([], false);
  write(file, md.replace('name: ' + name, 'name: another'));
  install([], false);
  assert.deepEqual(readdirSync(home), []);
});

test('пользовательский CODEX_HOME применяется только к глобальным правилам', t => {
  const { project, fallback } = fixture(t);
  const custom = join(fallback, 'особый профиль');
  const result = spawnSync(process.execPath, ['scripts/install.mjs'], {
    cwd: project, encoding: 'utf8', env: { ...process.env, HOME: fallback, USERPROFILE: fallback, CODEX_HOME: custom },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readFileSync(join(custom, 'AGENTS.md'), 'utf8').includes('$design-by-metaphor'));
  assert.ok(statSync(join(fallback, '.agents', 'skills', name, 'SKILL.md')).isFile());
  assert.ok(!readdirSync(fallback).includes('.codex'));
});

test('установка не мешает другому процессу с активной блокировкой', t => {
  const { home, install } = fixture(t);
  mkdirSync(join(home, '.agents', 'ghostexe68-state', 'install.lock'), { recursive: true });
  const before = snapshot(home);
  install([], false);
  assert.deepEqual(snapshot(home), before);
});

test('повреждённые метки сохраняют исходные инструкции и прерывают установку', t => {
  const { home, agents, install } = fixture(t);
  write(agents, '# Мои инструкции\n<!-- ghostexe68/skills:begin -->\nЛичный текст\n');
  const before = snapshot(home);
  install([], false);
  assert.deepEqual(snapshot(home), before);
});

for (const [fault, description] of [
  ['copy', 'EIO при рекурсивном копировании папки'],
  ['rename', 'EACCES или EPERM при переименовании папки'],
  ['staging', 'EIO при создании .install-skills-*/new в каталоге состояния'],
]) {
  test('Windows, установка и обновление с имитацией ' + description, t => {
    const { install, home, agents, project, skills } = fixture(t);
    const source = join(project, 'skills', name);
    const other = join(skills, 'other', 'notes.txt');
    const obsolete = join(source, 'legacy', 'obsolete.md');
    write(obsolete, 'Старый документ');
    write(other, 'Сохранить локальные данные');
    write(agents, '# Правила пользователя\n');
    install([], true, fault);
    assert.deepEqual(snapshot(join(skills, name)), snapshot(source));
    unlinkSync(obsolete);
    write(join(source, 'references', 'new.md'), 'Ещё один документ');
    install([], true, fault);
    assert.deepEqual(snapshot(join(skills, name)), snapshot(source));
    assert.equal(readFileSync(other, 'utf8'), 'Сохранить локальные данные');
    assert.ok(readFileSync(agents, 'utf8').startsWith('# Правила пользователя\n'));
    const before = snapshot(home);
    install([], true, fault);
    install(['--check']);
    assert.deepEqual(snapshot(home), before);
  });
}

for (const [fault, description] of [
  ['locked-file', 'отказ при записи нового файла'],
  ['locked-target', 'отказ при переносе файла после частичного обновления'],
]) {
  test(description + ' сохраняет прежнюю версию и допускает повтор', t => {
    const { install, home, project } = fixture(t);
    install();
    const before = snapshot(home);
    const refs = join(project, 'skills', name, 'references');
    write(join(refs, 'beyond.md'), 'Изменённый документ');
    write(join(refs, 'extra.md'), 'Добавленный документ');
    write(join(refs, 'zz-locked.md'), 'Заблокированный документ');
    assert.match(install([], false, fault), /zz-locked\.md/);
    assert.deepEqual(snapshot(home), before);
    install();
    install(['--check']);
  });
}
