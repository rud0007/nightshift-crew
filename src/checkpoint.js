import fs from "node:fs";
import path from "node:path";

const STATE_DIR = path.resolve("state");
const CHECKPOINT_FILE = path.join(STATE_DIR, "checkpoint.json");
const TEMP_FILE = path.join(STATE_DIR, "checkpoint.tmp.json");

const DEFAULT_STATE = {
  runId: new Date().toISOString(),
  cycle: 0,
  completedIds: [],
  failedItems: [],
  draftedFixes: [],
  resumedCount: 0,
  lastUpdated: new Date().toISOString(),
};

export function loadCheckpoint() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  if (!fs.existsSync(CHECKPOINT_FILE)) {
    return { ...DEFAULT_STATE };
  }
  try {
    const raw = fs.readFileSync(CHECKPOINT_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULT_STATE,
      ...parsed,
      resumedCount: (parsed.resumedCount || 0) + 1,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function saveCheckpoint(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const payload = {
    ...state,
    lastUpdated: new Date().toISOString(),
  };
  fs.writeFileSync(TEMP_FILE, JSON.stringify(payload, null, 2), "utf8");
  fs.renameSync(TEMP_FILE, CHECKPOINT_FILE);
}