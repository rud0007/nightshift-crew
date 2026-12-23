import fs from "node:fs";
import path from "node:path";

const LOG_DIR = path.resolve("runs");
const LOG_FILE = path.join(LOG_DIR, "night-shift.log");

export function logEvent(agent, message, level = "INFO") {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] [${level}] [${agent}] ${message}\n`;
  fs.appendFileSync(LOG_FILE, line, "utf8");
  console.log(line.trim());
}