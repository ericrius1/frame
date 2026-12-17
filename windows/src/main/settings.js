'use strict';
// Persistent settings in %APPDATA%\Frame\settings.json (keys mirror the Mac app's defaults).
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const pipeline = require('./pipeline');

const AUDIO_MODES = ['none', 'microphone', 'system', 'both'];

class Settings extends EventEmitter {
  constructor(directory, picturesDirectory) {
    super();
    this.file = path.join(directory, 'settings.json');
    this.defaults = {
      saveDirectoryPath: path.join(picturesDirectory, 'Frame'),
      audioMode: 'none',
      previewSide: 'left',
      pipelineEnabled: true,
      pipelineEndpointURL: pipeline.defaults.endpointURL,
      pipelineAutoSendRecordings: true,
      pipelineSeries: pipeline.defaults.series,
      pipelineCourseDay: pipeline.defaults.courseDay
    };
    this.values = { ...this.defaults };
    try {
      const stored = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (stored && typeof stored === 'object') Object.assign(this.values, stored);
    } catch {
      // First launch or unreadable file: keep defaults.
    }
    this.values = this.sanitized(this.values);
  }

  sanitized(values) {
    const next = { ...values };
    if (typeof next.saveDirectoryPath !== 'string' || !path.isAbsolute(next.saveDirectoryPath)) {
      next.saveDirectoryPath = this.defaults.saveDirectoryPath;
    }
    if (!AUDIO_MODES.includes(next.audioMode)) next.audioMode = 'none';
    next.previewSide = next.previewSide === 'right' ? 'right' : 'left';
    next.pipelineEnabled = next.pipelineEnabled !== false;
    next.pipelineAutoSendRecordings = next.pipelineAutoSendRecordings !== false;
    for (const key of ['pipelineEndpointURL', 'pipelineSeries', 'pipelineCourseDay']) {
      if (typeof next[key] !== 'string') next[key] = this.defaults[key];
    }
    return next;
  }

  get(key) { return this.values[key]; }

  all() { return { ...this.values }; }

  set(patch) {
    const before = this.values;
    const next = this.sanitized({ ...before, ...patch });
    const changed = Object.keys(next).filter((key) => next[key] !== before[key]);
    if (!changed.length) return;
    this.values = next;
    this.save();
    this.emit('change', changed, this.all());
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const staged = `${this.file}.tmp`;
    fs.writeFileSync(staged, JSON.stringify(this.values, null, 2));
    fs.renameSync(staged, this.file);
  }

  get pipelineConfig() {
    return {
      enabled: this.values.pipelineEnabled,
      endpointURL: this.values.pipelineEndpointURL,
      autoSendRecordings: this.values.pipelineAutoSendRecordings,
      series: this.values.pipelineSeries,
      courseDay: this.values.pipelineCourseDay,
      sourceApp: pipeline.defaults.sourceApp,
      machine: pipeline.defaults.machine
    };
  }
}

module.exports = { Settings, AUDIO_MODES };
