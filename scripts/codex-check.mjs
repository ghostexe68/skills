import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, toNamespacedPath } from 'node:path';
import { createInterface } from 'node:readline';

function findCodex() {
  const windows = process.platform === 'win32';
  const cwd = realpathSync(process.cwd());
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    if (!isAbsolute(dir)) continue;
    try {
      if (!relative(cwd, realpathSync(dir))) continue;
      const exe = join(dir, windows ? 'codex.exe' : 'codex');
      if (statSync(exe, { throwIfNoEntry: false })?.isFile()) {
        accessSync(exe, constants.X_OK);
        return [exe];
      }
      // Обходим npm-обёртки .cmd и .ps1 без запуска командной оболочки.
      if (windows && ['codex.cmd', 'codex.ps1'].some(file => existsSync(join(dir, file)))) {
        const cli = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
        if (statSync(cli, { throwIfNoEntry: false })?.isFile()) return [process.execPath, cli];
      }
    } catch {
      // Пропускаем недоступный каталог PATH.
    }
  }
  throw new Error('Codex CLI не найден в PATH. Установите Codex CLI и откройте новый терминал.');
}

async function listSkills(home) {
  const [executable, ...args] = findCodex();
  const failure = new Error('Не удалось запустить codex app-server. Проверьте версию Codex CLI.');
  let child;
  try {
    child = spawn(executable, [...args, 'app-server'], {
      cwd: home, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    });
  } catch {
    throw failure;
  }

  const closed = new Promise(resolve => child.once('close', resolve));
  let timer;
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    timer = setTimeout(() => {
      reject(new Error('Codex CLI не ответил за 25 секунд.'));
      child.kill('SIGKILL');
    }, 25_000);
    child.once('close', () => reject(failure));
    child.on('error', () => reject(failure));
    child.stdin.on('error', () => reject(failure));
    lines.on('error', () => reject(failure));
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg?.id !== 1 && msg?.id !== 2) return;
      if (msg.error) return reject(new Error('Ошибка протокола Codex. Проверьте версию CLI и конфигурацию.'));
      if (msg.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'skills/list', params: { cwds: [home], forceReload: true } });
      } else {
        const skills = msg.result?.data?.[0]?.skills;
        if (!Array.isArray(skills)) return reject(new Error('Codex вернул неверный формат списка навыков.'));
        resolve(skills);
      }
    });
    const clientInfo = { name: 'skill_check', title: 'Skill check', version: '1.0.0' };
    send({ id: 1, method: 'initialize', params: { clientInfo, capabilities: null } });
  }).finally(async () => {
    clearTimeout(timer);
    child.stdin.end();
    const stop = setTimeout(() => {
      child.stdout.destroy();
      child.kill('SIGKILL');
    }, 750);
    await closed;
    clearTimeout(stop);
  });
}

export async function verifyCodex(names, skillsDir) {
  const skills = await listSkills(dirname(dirname(skillsDir)));
  for (const name of names) {
    const expected = toNamespacedPath(join(skillsDir, name, 'SKILL.md'));
    const match = skills.find(skill => skill?.name === name && typeof skill.path === 'string'
      && isAbsolute(skill.path) && !relative(expected, toNamespacedPath(skill.path)));
    if (!match) throw new Error('Codex не обнаружил установленный навык ' + name + ' в ожидаемом каталоге.');
    if (match.enabled !== true) throw new Error('Навык ' + name + ' отключён в Codex.');
    console.log('Codex обнаружил навык ' + name + ' и подтвердил, что он включён.');
  }
}
