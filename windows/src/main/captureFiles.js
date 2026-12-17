'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function pad(n) { return String(n).padStart(2, '0'); }

function timestamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} at ` +
    `${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
}

function shortID() {
  return crypto.randomUUID().slice(0, 4).toUpperCase();
}

/** "Frame Screenshot 2026-12-17 at 14.50.12 AB12.png", like the Mac app. */
function newCaptureName(kind, date = new Date()) {
  const label = kind === 'screenshot' ? 'Screenshot' : 'Recording';
  return `Frame ${label} ${timestamp(date)} ${shortID()}.${kind === 'screenshot' ? 'png' : 'mp4'}`;
}

function stripTrimmedSuffix(stem) {
  return stem.replace(/\s+\(Trimmed(?:\s+\d+)?\)$/, '');
}

function trimmedPath(sourcePath, folder, extension = 'mp4') {
  const base = stripTrimmedSuffix(path.basename(sourcePath, path.extname(sourcePath)));
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? ' (Trimmed)' : ` (Trimmed ${index})`;
    const candidate = path.join(folder, `${base}${suffix}.${extension}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
}

/** Candidate names for a save: "name.png", "name (2).png", "name (3).png", ... */
function saveCandidate(directory, fileName, suffix) {
  if (suffix === 1) return path.join(directory, fileName);
  const ext = path.extname(fileName);
  const stem = path.basename(fileName, ext);
  return path.join(directory, `${stem} (${suffix})${ext}`);
}

/**
 * Copy `source` into `directory` without replacing anything. The copy is staged
 * first, so the final file only appears once all of it is written.
 */
async function saveCopy(source, directory) {
  await fs.promises.mkdir(directory, { recursive: true });
  const resolvedSource = path.resolve(source);
  const direct = path.join(directory, path.basename(source));
  if (path.resolve(direct).toLowerCase() === resolvedSource.toLowerCase()) {
    await fs.promises.access(resolvedSource);
    return resolvedSource;
  }
  const staged = path.join(directory, `.Frame-save-${crypto.randomUUID()}.partial`);
  await fs.promises.copyFile(source, staged);
  try {
    for (let suffix = 1; suffix < 10000; suffix += 1) {
      const candidate = saveCandidate(directory, path.basename(source), suffix);
      try {
        await fs.promises.link(staged, candidate);
        return candidate;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        // Hard links need NTFS on one volume. Fall back to an exclusive copy.
        try {
          await fs.promises.copyFile(staged, candidate, fs.constants.COPYFILE_EXCL);
          return candidate;
        } catch (copyError) {
          if (copyError.code === 'EEXIST') continue;
          throw copyError;
        }
      }
    }
    throw new Error('Could not find a free file name in the save folder.');
  } finally {
    await fs.promises.rm(staged, { force: true });
  }
}

module.exports = { newCaptureName, stripTrimmedSuffix, trimmedPath, saveCandidate, saveCopy, timestamp };
