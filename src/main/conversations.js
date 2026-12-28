const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { lastTurnEvent } = require('./codex-rollout');

function cleanWinPath(p) {
  if (!p) return '';
  return String(p).replace(/^\\\\\?\\/, '');
}

function fileUriToWinPath(uri) {
  if (!uri) return '';
  try {
    let s = String(uri);
    if (s.startsWith('file:///')) {
      s = decodeURIComponent(s.slice(8)).replace(/\//g, '\\');
      return s;
    }
    return s;
  } catch (_) {
    return String(uri);
  }
}

const statusCache = new Map();

async function inspectCodexRolloutStatus(rolloutPath) {
  const file = cleanWinPath(rolloutPath);
  try {
    const stat = await fs.promises.stat(file);
    let entry = statusCache.get(file);
    if (!entry || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
      const event = await lastTurnEvent(file, stat.size);
      entry = {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        type: event?.type,
        turnId: event?.turn_id,
        needsContinue: event?.type === 'task_complete' && Boolean(event.error || !event.last_agent_message),
      };
      if (statusCache.size >= 200) statusCache.delete(statusCache.keys().next().value);
      statusCache.set(file, entry);
    }
    return {
      externalBusy: entry.type === 'task_started',
      needsContinue: entry.needsContinue,
      lastTurnAt: new Date(stat.mtimeMs).toISOString(),
      turnId: entry.turnId,
      turnType: entry.type,
    };
  } catch {
    return { externalBusy: false, needsContinue: false, lastTurnAt: null };
  }
}

function readAntigravityAnnotations() {
  const annDir = path.join(os.homedir(), '.gemini', 'antigravity', 'annotations');
  const map = new Map();
  if (!fs.existsSync(annDir)) return map;

  try {
    for (const fn of fs.readdirSync(annDir)) {
      if (!fn.endsWith('.pbtxt')) continue;
      const id = fn.slice(0, -6);
      try {
        const txt = fs.readFileSync(path.join(annDir, fn), 'utf8');
        const titleMatch = txt.match(/title:"((?:[^"\\]|\\.)*)"/);
        let title = '';
        if (titleMatch) {
          try {
            title = JSON.parse(`"${titleMatch[1]}"`);
          } catch (_) {
            title = titleMatch[1];
          }
        }
        const archived = /\barchived:\s*true\b/.test(txt);
        const pinned = /\bpinned:\s*true\b/.test(txt);
        map.set(id, { title, archived, pinned });
      } catch (_) {}
    }
  } catch (_) {}

  return map;
}

async function normalizeCodexRow(r) {
  const id = String(r.id || '').trim();
  const rawTitle = String(r.title || '').replace(/\s+/g, ' ').trim();
  const customName = String(r.name || '').trim();
  const displayName = customName || rawTitle.slice(0, 56) || id;
  const updatedSec = Number(r.updated_at) || 0;
  const updatedMs = Number(r.updated_at_ms) || (updatedSec > 1e12 ? updatedSec : updatedSec * 1000);
  const status = await inspectCodexRolloutStatus(r.rollout_path);
  const isPinned = Boolean(r.is_pinned) || Boolean(r.is_section_pinned);
  const pinOrder = r.section_position !== null && r.section_position !== undefined ? Number(r.section_position) : Number.MAX_SAFE_INTEGER;

  return {
    key: `codex:${id}`,
    executor: 'codex',
    id,
    title: displayName,
    cwd: cleanWinPath(r.cwd || ''),
    rolloutPath: cleanWinPath(r.rollout_path || ''),
    updatedAt: updatedMs ? new Date(updatedMs).toISOString() : null,
    updatedMs,
    isPinned,
    pinOrder,
    externalBusy: status.externalBusy,
    needsContinue: status.needsContinue,
    lastTurnAt: status.lastTurnAt,
    turnId: status.turnId,
    turnType: status.turnType,
    model: String(r.model || '').trim(),
    reasoningEffort: String(r.reasoning_effort || '').trim(),
    modelProvider: String(r.model_provider || '').trim(),
  };
}

function normalizeAntigravityRow(r, annMap) {
  const id = String(r.conversation_id || '').trim();
  const ann = annMap.get(id);
  if (ann && ann.archived) return null;

  const title =
    (ann && ann.title ? ann.title.trim() : '') ||
    String(r.title || '').trim() ||
    String(r.preview || '').trim().slice(0, 56) ||
    id.slice(0, 8);

  let cwd = '';
  try {
    const uris = JSON.parse(r.workspace_uris || '[]');
    if (Array.isArray(uris) && uris.length > 0) {
      cwd = fileUriToWinPath(uris[0]);
    }
  } catch (_) {}

  const updatedMs = r.last_modified_time ? Date.parse(r.last_modified_time) : 0;
  const statusStr = String(r.status || '');
  const externalBusy = /RUNNING/i.test(statusStr);

  return {
    key: `antigravity:${id}`,
    executor: 'antigravity',
    id,
    title,
    cwd,
    rolloutPath: '',
    updatedAt: Number.isFinite(updatedMs) && updatedMs > 0 ? new Date(updatedMs).toISOString() : null,
    updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
    isPinned: Boolean(ann && ann.pinned),
    pinOrder: 0,
    externalBusy,
    needsContinue: false,
  };
}

function querySqliteViaNode(dbPath, sql, params) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

function querySqliteViaPython(dbPath, sql, params) {
  return new Promise((resolve, reject) => {
    const script = `
import sqlite3, json, sys
db_path, sql, params_json = sys.argv[1], sys.argv[2], sys.argv[3]
conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
conn.row_factory = sqlite3.Row
rows = conn.execute(sql, json.loads(params_json)).fetchall()
print(json.dumps([dict(r) for r in rows], ensure_ascii=False))
`;
    const child = spawn('python', ['-c', script, dbPath, sql, JSON.stringify(params)], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (_) {}
      reject(new Error('SQLite query timeout'));
    }, 8000);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr || `python exit ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function querySqliteReadOnly(dbPath, sql, params = []) {
  if (!fs.existsSync(dbPath)) return [];
  try {
    return querySqliteViaNode(dbPath, sql, params);
  } catch (_) {
    return await querySqliteViaPython(dbPath, sql, params);
  }
}

// Only a single plain pasted paragraph can be reused on an explicit retry.
// Unknown draft formats, extra context, edits and attachments fail closed.
async function matchesCodexPaste(threadId, promptText) {
  if (!threadId || !promptText?.trim() || /[\r\n]/.test(promptText)) return false;
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  try {
    const rows = await querySqliteReadOnly(
      path.join(codexHome, '.codex-global-state.sqlite'),
      "SELECT json_extract(value, ?) AS draft FROM settings WHERE key = 'composer-prompt-drafts-v2'",
      ['$."local:' + threadId + '"']
    );
    const matches = rows.filter((row) => row.draft);
    if (matches.length !== 1) return false;
    const draft = JSON.parse(matches[0].draft);
    if (Object.keys(draft).some((key) => !['prompt', 'pullRequestChecks'].includes(key)) ||
        !Array.isArray(draft.pullRequestChecks) || draft.pullRequestChecks.length) return false;
    const prompt = draft.prompt;
    if (Object.keys(prompt).some((key) => !['document', 'plainTextMode'].includes(key))) return false;
    const doc = prompt.document;
    const paragraph = doc.content?.[0];
    const part = paragraph?.content?.[0];
    return doc.type === 'doc' && doc.content.length === 1 && paragraph?.type === 'paragraph' &&
      paragraph.content?.length === 1 && part?.type === 'text' && part.text === promptText &&
      part.marks?.length === 1 && part.marks[0].type === 'literalPaste';
  } catch {
    return false;
  }
}

async function findCodexConversation(threadId) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  let rows;
  try {
    rows = await querySqliteReadOnly(
      dbPath,
      'SELECT id, name, title, cwd, rollout_path, model, reasoning_effort, model_provider FROM threads WHERE id = ? LIMIT 1',
      [threadId]
    );
  } catch (_) {
    rows = await querySqliteReadOnly(
      dbPath,
      'SELECT id, name, title, cwd, rollout_path FROM threads WHERE id = ? LIMIT 1',
      [threadId]
    );
  }
  const [row] = rows;
  if (!row) return null;
  const conversation = await normalizeCodexRow(row);
  conversation.windowTitle = String(row.name || row.title || conversation.title).trim();
  return conversation;
}

async function listCodexConversations(limit = 100) {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dbPath = path.join(codexHome, 'state_5.sqlite');
  // Preserve exact Codex Desktop Pinned section order (section_position ASC), then non-pinned by newest updated_at DESC!
  const sql = `
    SELECT
      t.id, t.name, t.title, t.cwd, t.rollout_path, t.updated_at, t.updated_at_ms,
      t.model, t.reasoning_effort, t.model_provider,
      t.is_pinned, t.section_position,
      CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN 1 ELSE 0 END AS is_section_pinned
    FROM threads t
    LEFT JOIN thread_sections s ON t.thread_section_id = s.id
    WHERE t.archived = 0
    ORDER BY
      CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN 0 ELSE 1 END ASC,
      CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN COALESCE(t.section_position, 999999999) ELSE 0 END ASC,
      t.updated_at DESC
    LIMIT ?
  `;
  try {
    const rows = await querySqliteReadOnly(dbPath, sql, [limit]);
    return await Promise.all(rows.map(normalizeCodexRow));
  } catch (_) {
    try {
      const fallbackSql = `
        SELECT
          t.id, t.name, t.title, t.cwd, t.rollout_path, t.updated_at, t.updated_at_ms,
          t.is_pinned, t.section_position,
          CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN 1 ELSE 0 END AS is_section_pinned
        FROM threads t
        LEFT JOIN thread_sections s ON t.thread_section_id = s.id
        WHERE t.archived = 0
        ORDER BY
          CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN 0 ELSE 1 END ASC,
          CASE WHEN s.name = 'Pinned' OR t.is_pinned = 1 THEN COALESCE(t.section_position, 999999999) ELSE 0 END ASC,
          t.updated_at DESC
        LIMIT ?
      `;
      const rows = await querySqliteReadOnly(dbPath, fallbackSql, [limit]);
      return await Promise.all(rows.map(normalizeCodexRow));
    } catch (_) {
      return [];
    }
  }
}

async function listAntigravityConversations(limit = 100) {
  const agDb = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
  const annMap = readAntigravityAnnotations();
  const sql = `
    SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time
    FROM conversation_summaries
    WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '')
      AND (title IS NOT NULL AND title != '')
    ORDER BY last_modified_time DESC
    LIMIT ?
  `;
  try {
    const rows = await querySqliteReadOnly(agDb, sql, [limit]);
    const list = rows.map((r) => normalizeAntigravityRow(r, annMap)).filter(Boolean);
    list.sort((a, b) => {
      if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
      return (b.updatedMs || 0) - (a.updatedMs || 0);
    });
    return list;
  } catch (_) {
    return [];
  }
}

async function isConversationExternallyBusy(executor, threadId, rolloutPath) {
  if (!threadId) return false;
  if (executor === 'codex') {
    if (rolloutPath && path.basename(rolloutPath).endsWith(`-${threadId}.jsonl`)) {
      return (await inspectCodexRolloutStatus(rolloutPath)).externalBusy;
    }
    try {
      const conversation = await findCodexConversation(threadId);
      return Boolean(conversation?.externalBusy);
    } catch (_) {}
    return false;
  }

  if (executor === 'antigravity') {
    const agDb = path.join(os.homedir(), '.gemini', 'antigravity', 'conversation_summaries.db');
    try {
      const rows = await querySqliteReadOnly(
        agDb,
        'SELECT status FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        [threadId]
      );
      if (rows.length > 0) {
        return /RUNNING/i.test(String(rows[0].status || ''));
      }
    } catch (_) {}
  }
  return false;
}

module.exports = {
  findCodexConversation,
  matchesCodexPaste,
  listCodexConversations,
  listAntigravityConversations,
  inspectCodexRolloutStatus,
  isConversationExternallyBusy,
};
