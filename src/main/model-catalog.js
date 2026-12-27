const fs = require('fs');
const os = require('os');
const path = require('path');

const AGY_MODEL_ROWS = [
  ['gemini-4-neon-high', 'Gemini Neon'],
  ['gemini-4-neon-xhigh', 'Gemini Neon'],
  ['gemini-4-neon-medium', 'Gemini Neon'],
  ['gemini-4-neon-low', 'Gemini Neon'],
  ['gemini-4-carbon-medium', 'Gemini Carbon'],
  ['gemini-4-carbon-high', 'Gemini Carbon'],
  ['gemini-4-carbon-low', 'Gemini Carbon'],
  ['gemini-helium-high', 'Gemini Helium'],
  ['gemini-helium-xhigh', 'Gemini Helium'],
  ['gemini-helium-medium', 'Gemini Helium'],
  ['gemini-helium-low', 'Gemini Helium'],
  ['gemini-4-hydrogen-high', 'Gemini Hydrogen'],
  ['gemini-4-hydrogen-xhigh', 'Gemini Hydrogen'],
  ['gemini-4-hydrogen-medium', 'Gemini Hydrogen'],
  ['gemini-4-hydrogen-low', 'Gemini Hydrogen'],
  ['gemini-pro-orchestrator-neon', 'Gemini Orchestrator Neon'],
  ['gemini-pro-orchestrator', 'Gemini Orchestrator Carbon'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5'],
];

const AGY_EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
let codexCache = { file: '', mtimeMs: 0, models: [] };

function readJsonModels(file) {
  try {
    const stat = fs.statSync(file);
    if (codexCache.file === file && codexCache.mtimeMs === stat.mtimeMs) return codexCache.models;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const rows = Array.isArray(parsed) ? parsed : parsed.models || parsed.data || [];
    const models = rows
      .filter((row) => row && row.slug && row.visibility !== 'hide')
      .map((row) => ({
        id: String(row.slug),
        label: String(row.display_name || row.slug),
        defaultEffort: String(row.default_reasoning_level || ''),
        efforts: Array.isArray(row.supported_reasoning_levels)
          ? row.supported_reasoning_levels.map((level) => String(level.effort || '')).filter(Boolean)
          : [],
      }))
      .filter((row) => row.id);
    codexCache = { file, mtimeMs: stat.mtimeMs, models };
    return models;
  } catch (_) {
    return [];
  }
}

function readCodexModels() {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const candidates = [
    path.join(codexHome, 'magpie-models.json'),
    path.join(codexHome, 'models_cache.json'),
  ];
  for (const file of candidates) {
    const models = readJsonModels(file);
    if (models.length > 0) return models;
  }
  return [
    { id: 'codex/gpt-6.3-astra', label: 'GPT-6.3 Astra · ChatGPT', defaultEffort: 'max', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
    { id: 'codex/gpt-6.2-sol', label: 'GPT-6.2 Sol · ChatGPT', defaultEffort: 'max', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'codex/gpt-6.1-terra', label: 'GPT-6.1 Terra · ChatGPT', defaultEffort: 'max', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    { id: 'codex/gpt-6-luna', label: 'GPT-6 Luna · ChatGPT', defaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  ];
}

function getAgyModels() {
  const groups = new Map();
  for (const [rawId, rawLabel] of AGY_MODEL_ROWS) {
    const match = rawId.match(/^(.*)-(low|medium|high|xhigh)$/);
    const id = match ? match[1] : rawId;
    const effort = match ? match[2] : '';
    const current = groups.get(id) || { id, label: rawLabel, defaultEffort: effort, efforts: [] };
    if (effort && !current.efforts.includes(effort)) current.efforts.push(effort);
    groups.set(id, current);
  }
  return Array.from(groups.values()).map((model) => ({
    ...model,
    efforts: AGY_EFFORT_ORDER.filter((effort) => model.efforts.includes(effort)),
  }));
}

function getModelCatalog() {
  return {
    codex: readCodexModels(),
    antigravity: getAgyModels(),
  };
}

function resolveModelOptions(queue, settings) {
  const agy = queue.executor === 'antigravity';
  const defaultModel = agy ? settings.defaultAgyModel : settings.defaultCodexModel;
  const model = queue.model || queue.nativeModel || (queue.threadId ? '' : defaultModel) || '';
  const suffix = agy && model.match(/-(low|medium|high|xhigh)$/);
  const id = suffix ? model.slice(0, -suffix[0].length) : model;
  const spec = getModelCatalog()[queue.executor].find((row) => row.id === id ||
    (!agy && !id.includes('/') && row.id === 'codex/' + id));
  let effort = queue.reasoningEffort || suffix?.[1] || queue.nativeReasoningEffort || '';
  if (spec && !spec.efforts.includes(effort) && (agy || effort || queue.model)) {
    effort = spec.defaultEffort || '';
  }
  // agy lists concrete IDs such as gemini-4-carbon-medium, never just the family.
  if (agy && spec?.efforts.length) return { model: id + '-' + effort, reasoningEffort: effort };
  return { model, reasoningEffort: effort };
}

module.exports = { getModelCatalog, resolveModelOptions };
