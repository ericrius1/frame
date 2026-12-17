// Builds native/FrameShare.cs into bin/FrameShare.exe with the C# compiler that ships
// with Windows (.NET Framework 4.x) and the WinRT metadata in System32.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const windir = process.env.WINDIR || 'C:\\Windows';
const framework = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319');
const csc = path.join(framework, 'csc.exe');
const winmd = path.join(windir, 'System32', 'WinMetadata');

if (!existsSync(csc)) {
  console.error(`C# compiler not found at ${csc}`);
  process.exit(1);
}

const out = path.join(root, 'bin', 'FrameShare.exe');
mkdirSync(path.dirname(out), { recursive: true });
const references = [
  path.join(winmd, 'Windows.ApplicationModel.winmd'),
  path.join(winmd, 'Windows.Storage.winmd'),
  path.join(winmd, 'Windows.Foundation.winmd'),
  path.join(framework, 'System.Runtime.dll'),
  path.join(framework, 'System.Runtime.InteropServices.WindowsRuntime.dll'),
  path.join(framework, 'System.Threading.Tasks.dll'),
  'System.Windows.Forms.dll',
  'System.Drawing.dll'
];
const args = [
  '/nologo', '/target:winexe', '/optimize+', '/platform:anycpu',
  `/win32icon:${path.join(root, 'assets', 'frame.ico')}`,
  `/out:${out}`,
  ...references.map((r) => `/reference:${r}`),
  path.join(root, 'native', 'FrameShare.cs')
];
execFileSync(csc, args, { stdio: 'inherit' });
console.log(`Built ${path.relative(root, out)}`);
