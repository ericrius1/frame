'use strict';
// Media pipeline: POST a finished capture to an HTTP ingest endpoint (Social Studio's
// /api/ingest/upload contract), the same requests the Mac app's MediaPipelineClient makes.
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const defaults = {
  endpointURL: '',
  series: 'day-in-the-life',
  courseDay: '',
  sourceApp: 'frame',
  machine: 'windows-rtx5090'
};
const suggestedSeries = ['day-in-the-life', 'deep-atlas-intensive', 'shipped-proof'];

function validatedEndpointURL(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

function healthCheckURL(endpoint) {
  const url = new URL(endpoint.toString());
  url.search = '';
  url.hash = '';
  const index = url.pathname.indexOf('/api/ingest');
  if (index >= 0) url.pathname = `${url.pathname.slice(0, index)}/api/overview`;
  return url;
}

function resolvedTags(series, machine, extra = []) {
  const result = [];
  const seen = new Set();
  const add = (raw) => {
    const value = String(raw || '').trim();
    if (!value) return;
    const key = value.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(value);
  };
  add('frame');
  add(series);
  add(machine);
  for (const tag of extra) String(tag).split(',').forEach(add);
  return result;
}

/** JavaScript's encodeURIComponent keeps the header ASCII and decodes back exactly. */
function encodeHeaderNote(note) {
  const trimmed = String(note || '').trim();
  return trimmed ? encodeURIComponent(trimmed) : null;
}

function buildUploadURL(filePath, config, { title, tags = [] } = {}) {
  const base = validatedEndpointURL(config.endpointURL);
  if (!base) throw pipelineError('invalidEndpoint', config.endpointURL);
  const url = new URL(base.toString());
  for (const key of ['filename', 'sourceApp', 'machine', 'series', 'courseDay', 'title', 'tags']) {
    url.searchParams.delete(key);
  }
  url.searchParams.append('filename', path.basename(filePath));
  url.searchParams.append('sourceApp', config.sourceApp || defaults.sourceApp);
  url.searchParams.append('machine', config.machine || defaults.machine);
  const series = String(config.series || '').trim();
  if (series) url.searchParams.append('series', series);
  const day = String(config.courseDay || '').trim();
  if (day) url.searchParams.append('courseDay', day);
  const trimmedTitle = String(title || '').trim();
  if (trimmedTitle) url.searchParams.append('title', trimmedTitle);
  const tagList = resolvedTags(series, config.machine || defaults.machine, tags);
  if (tagList.length) url.searchParams.append('tags', tagList.join(','));
  return url;
}

function badgeSummary(result) {
  if (result && result.draftedCount > 0) {
    return `Sent (${result.draftedCount} ${result.draftedCount === 1 ? 'draft' : 'drafts'})`;
  }
  return 'Sent';
}

function decodeUploadResponse(text, statusCode) {
  let payload = null;
  try { payload = JSON.parse(text); } catch { payload = null; }
  if (statusCode < 200 || statusCode > 299) {
    const message = (payload && (payload.error || payload.message)) || String(text || '').trim();
    throw pipelineError('serverRejected', message ? `Pipeline returned HTTP ${statusCode}: ${message}` : `Pipeline returned HTTP ${statusCode}.`);
  }
  if (!payload || typeof payload !== 'object') throw pipelineError('invalidResponse');
  if (payload.ok === false) {
    throw pipelineError('serverRejected', `Pipeline returned HTTP ${statusCode}: ${payload.error || payload.message || 'Upload rejected by pipeline.'}`);
  }
  const record = payload.record || {};
  return {
    recordId: record.id || null,
    clipCount: Array.isArray(record.clips) ? record.clips.length : 0,
    draftedCount: Number(payload.draftedCount) || 0,
    statusCode
  };
}

function pipelineError(kind, detail = '') {
  const messages = {
    disabled: 'Media pipeline is disabled in Settings.',
    invalidEndpoint: detail ? `Invalid pipeline URL: ${detail}` : 'Pipeline endpoint URL is empty. Set it in Settings.',
    missingFile: `Capture file is missing at ${detail}.`,
    invalidResponse: 'Pipeline returned an unexpected response.'
  };
  const error = new Error(messages[kind] || detail);
  error.kind = kind;
  return error;
}

function networkMessage(error) {
  const code = error && (error.code || (error.cause && error.cause.code));
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'Pipeline host not found. Check that Tailscale is connected.';
    case 'ECONNREFUSED':
      return 'Pipeline server isn’t reachable on that port.';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'The connection to the pipeline was lost.';
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
      return 'Pipeline request timed out.';
    case 'ENETUNREACH':
    case 'EHOSTUNREACH':
      return 'Offline. Check your network or Tailscale connection.';
    case 'CERT_HAS_EXPIRED':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'TLS certificate check failed for pipeline host.';
    default:
      return (error && error.message) || 'Pipeline request failed.';
  }
}

function request(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(url, { method, headers, timeout }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (body && typeof body.pipe === 'function') {
      body.on('error', (error) => req.destroy(error));
      body.pipe(req);
    } else {
      req.end(body || undefined);
    }
  });
}

async function upload(filePath, config, { title, notes, tags = [] } = {}) {
  if (!config.enabled) throw pipelineError('disabled');
  let stat;
  try { stat = await fs.promises.stat(filePath); } catch { throw pipelineError('missingFile', filePath); }
  const url = buildUploadURL(filePath, config, { title, tags });
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size };
  const note = encodeHeaderNote(notes);
  if (note) headers['X-Ingest-Notes'] = note;
  let response;
  try {
    response = await request(url, { method: 'POST', headers, body: fs.createReadStream(filePath), timeout: 120000 });
  } catch (error) {
    throw new Error(networkMessage(error));
  }
  return decodeUploadResponse(response.text, response.statusCode);
}

async function testConnection(endpointURL) {
  const endpoint = validatedEndpointURL(endpointURL);
  if (!endpoint) return { status: 'unreachable', message: pipelineError('invalidEndpoint', String(endpointURL || '').trim()).message };
  const started = Date.now();
  try {
    const response = await request(healthCheckURL(endpoint), { timeout: 8000 });
    const latencyMs = Math.max(1, Date.now() - started);
    if (response.statusCode >= 200 && response.statusCode <= 299) return { status: 'reachable', latencyMs };
    return { status: 'unreachable', message: `HTTP ${response.statusCode}` };
  } catch (error) {
    return { status: 'unreachable', message: networkMessage(error) };
  }
}

function statusSummary(config) {
  if (!config.enabled) return 'Disabled';
  const parts = [config.autoSendRecordings ? 'Auto-piping' : 'Manual'];
  const series = String(config.series || '').trim();
  const day = String(config.courseDay || '').trim();
  if (series) parts.push(series);
  if (day) parts.push(`Day ${day}`);
  return parts.join(' · ');
}

function shouldAutoSend(config) {
  return Boolean(config.enabled && config.autoSendRecordings && validatedEndpointURL(config.endpointURL));
}

module.exports = {
  defaults, suggestedSeries, validatedEndpointURL, healthCheckURL, resolvedTags, encodeHeaderNote,
  buildUploadURL, decodeUploadResponse, badgeSummary, upload, testConnection, statusSummary, shouldAutoSend
};
