import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./dev.ps1', import.meta.url));
const result = spawnSync('pwsh', ['-NoProfile', '-File', script, ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.code === 'ENOENT'
    ? 'PowerShell 7 (pwsh) не найден в PATH. Установите его командой winget install --id Microsoft.PowerShell, откройте новый терминал и проверьте pwsh --version.'
    : 'Не удалось запустить PowerShell 7. Проверьте, что pwsh --version работает из этого терминала.');
}
process.exitCode = result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
