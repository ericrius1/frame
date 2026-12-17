'use strict';
// Windows shell integrations Electron does not expose: file clipboard and the share sheet.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { app, shell } = require('electron');

// FrameShare.exe is built from native/FrameShare.cs (npm run native) and shipped in bin/.
const SHARE_HELPER = path.join(__dirname, '..', '..', 'bin', 'FrameShare.exe');

function powershell(args, { detached = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', ...args], {
      windowsHide: true,
      detached,
      stdio: detached ? 'ignore' : ['ignore', 'ignore', 'pipe']
    });
    if (detached) {
      child.unref();
      resolve();
      return;
    }
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(stderr.trim() || `PowerShell exited with ${code}`))));
  });
}

/** Put files on the clipboard as a file drop list (paste into Explorer, Slack, Discord...). */
function copyFiles(files) {
  const list = files.map((file) => `'${file.replace(/'/g, "''")}'`).join(',');
  return powershell(['-Command', `Set-Clipboard -LiteralPath ${list}`]);
}

/**
 * Open the Windows share sheet for a file. `point` is in physical screen pixels.
 * Falls back to showing the file in File Explorer if the helper is missing or fails.
 */
function share(file, point) {
  return new Promise((resolve) => {
    if (!fs.existsSync(SHARE_HELPER)) {
      reveal(file);
      resolve(false);
      return;
    }
    const args = [file];
    if (point) args.push(String(Math.round(point.x)), String(Math.round(point.y)));
    const child = spawn(SHARE_HELPER, args, { windowsHide: false, detached: true, stdio: 'ignore' });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      if (!ok) reveal(file);
      resolve(ok);
    };
    child.on('error', () => done(false));
    child.on('exit', (code) => done(code === 0));
    // The helper stays open while the sheet is up; once it has lasted a moment, let it go.
    setTimeout(() => { child.unref(); done(true); }, 4000);
  });
}

function reveal(file) {
  shell.showItemInFolder(file);
}

module.exports = { copyFiles, share, reveal, powershell, appPath: () => app.getAppPath() };
