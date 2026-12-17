// Packages Frame for Windows into out/Frame-win32-x64/Frame.exe.
// Builds the share helper first, then runs @electron/packager.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

execFileSync(process.execPath, [path.join(root, 'scripts', 'build-native.mjs')], { stdio: 'inherit' });

const paths = await packager({
  dir: root,
  out: path.join(root, 'out'),
  name: 'Frame',
  executableName: 'Frame',
  platform: 'win32',
  arch: 'x64',
  overwrite: true,
  prune: true,
  // No asar: bin/FrameShare.exe is spawned directly from the app folder.
  asar: false,
  icon: path.join(root, 'assets', 'frame.ico'),
  appVersion: pkg.version,
  buildVersion: pkg.version,
  appCopyright: `© ${new Date().getFullYear()} Eric Levin`,
  win32metadata: {
    CompanyName: 'Frame',
    FileDescription: 'Frame',
    ProductName: 'Frame',
    InternalName: 'Frame',
    OriginalFilename: 'Frame.exe'
  },
  ignore: [
    /^\/out($|\/)/,
    /^\/native($|\/)/,
    /^\/scripts($|\/)/,
    /^\/test($|\/)/,
    /^\/assets\/icon_.*\.png$/,
    /^\/README\.md$/,
    /^\/\.gitignore$/
  ]
});
console.log(`Packaged ${paths.map((p) => path.relative(root, p)).join(', ')}`);
