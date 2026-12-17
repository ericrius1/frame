'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { newCaptureName, stripTrimmedSuffix, trimmedPath, saveCopy } = require('../src/main/captureFiles');
const pipeline = require('../src/main/pipeline');

test('capture names match the Mac app', () => {
  const date = new Date(2026, 11, 17, 9, 5, 7);
  assert.match(newCaptureName('screenshot', date), /^Frame Screenshot 2026-12-17 at 09\.05\.07 [0-9A-F]{4}\.png$/);
  assert.match(newCaptureName('recording', date), /^Frame Recording 2026-12-17 at 09\.05\.07 [0-9A-F]{4}\.mp4$/);
});

test('trimmed names do not stack suffixes', () => {
  assert.equal(stripTrimmedSuffix('Clip (Trimmed)'), 'Clip');
  assert.equal(stripTrimmedSuffix('Clip (Trimmed 3)'), 'Clip');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-test-'));
  try {
    const first = trimmedPath(path.join(dir, 'Clip.mp4'), dir);
    assert.equal(path.basename(first), 'Clip (Trimmed).mp4');
    fs.writeFileSync(first, '');
    assert.equal(path.basename(trimmedPath(first, dir)), 'Clip (Trimmed 2).mp4');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saving never replaces an existing file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-test-'));
  try {
    const src = path.join(dir, 'src', 'Shot.png');
    fs.mkdirSync(path.dirname(src));
    fs.writeFileSync(src, 'one');
    const out = path.join(dir, 'out');
    const a = await saveCopy(src, out);
    const b = await saveCopy(src, out);
    assert.equal(path.basename(a), 'Shot.png');
    assert.equal(path.basename(b), 'Shot (2).png');
    assert.deepEqual(fs.readdirSync(out).sort(), ['Shot (2).png', 'Shot.png']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload URL carries the Social Studio ingest fields', () => {
  const url = pipeline.buildUploadURL('C:\\x\\Frame Recording.mp4', {
    endpointURL: 'https://pipeline.example.test:8805/api/ingest/upload',
    series: 'shipped-proof', courseDay: '4', sourceApp: 'frame', machine: 'windows-rtx5090'
  }, { title: 'Demo', tags: ['a, b', 'frame'] });
  assert.equal(url.pathname, '/api/ingest/upload');
  assert.equal(url.searchParams.get('filename'), 'Frame Recording.mp4');
  assert.equal(url.searchParams.get('sourceApp'), 'frame');
  assert.equal(url.searchParams.get('machine'), 'windows-rtx5090');
  assert.equal(url.searchParams.get('series'), 'shipped-proof');
  assert.equal(url.searchParams.get('courseDay'), '4');
  assert.equal(url.searchParams.get('title'), 'Demo');
  assert.equal(url.searchParams.get('tags'), 'frame,shipped-proof,windows-rtx5090,a,b');
});

test('an empty or non-http endpoint is rejected', () => {
  assert.equal(pipeline.validatedEndpointURL(''), null);
  assert.equal(pipeline.validatedEndpointURL('ftp://x/y'), null);
  assert.throws(() => pipeline.buildUploadURL('a.mp4', { endpointURL: '' }));
  assert.equal(pipeline.shouldAutoSend({ enabled: true, autoSendRecordings: true, endpointURL: '' }), false);
});

test('health check uses /api/overview next to the ingest path', () => {
  const url = pipeline.healthCheckURL(new URL('https://h.example.test:8805/api/ingest/upload?x=1'));
  assert.equal(url.toString(), 'https://h.example.test:8805/api/overview');
});

test('notes are header-safe and round-trip', () => {
  const note = 'Shipped “trim” — 50% faster ✓';
  const encoded = pipeline.encodeHeaderNote(`  ${note}  `);
  assert.match(encoded, /^[\x20-\x7e]+$/);
  assert.equal(decodeURIComponent(encoded), note);
  assert.equal(pipeline.encodeHeaderNote('   '), null);
});

test('upload responses decode drafts and errors', () => {
  const ok = pipeline.decodeUploadResponse(JSON.stringify({ ok: true, record: { id: 'r1', clips: [1, 2] }, draftedCount: 2 }), 200);
  assert.deepEqual(ok, { recordId: 'r1', clipCount: 2, draftedCount: 2, statusCode: 200 });
  assert.equal(pipeline.badgeSummary(ok), 'Sent (2 drafts)');
  assert.equal(pipeline.badgeSummary({ draftedCount: 1 }), 'Sent (1 draft)');
  assert.equal(pipeline.badgeSummary({ draftedCount: 0 }), 'Sent');
  assert.throws(() => pipeline.decodeUploadResponse('{"error":"nope"}', 500), /HTTP 500: nope/);
  assert.throws(() => pipeline.decodeUploadResponse('{"ok":false,"error":"bad"}', 200), /bad/);
});

test('status summary mirrors the Mac dashboard text', () => {
  assert.equal(pipeline.statusSummary({ enabled: false }), 'Disabled');
  assert.equal(pipeline.statusSummary({ enabled: true, autoSendRecordings: true, series: 'day-in-the-life', courseDay: '' }), 'Auto-piping · day-in-the-life');
  assert.equal(pipeline.statusSummary({ enabled: true, autoSendRecordings: false, series: '', courseDay: '3' }), 'Manual · Day 3');
});
