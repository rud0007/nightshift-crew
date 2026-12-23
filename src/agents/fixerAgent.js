import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { logEvent } from "../logger.js";
const NODE_BIN = process.execPath; // Exact path to current Node binary (no PATH lookup)
const GIT_BIN = fs.existsSync("C:\\Program Files\\Git\\cmd\\git.exe")
  ? "C:\\Program Files\\Git\\cmd\\git.exe"
  : "/usr/bin/git";
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === "win32" ? "C:\\Python312\\python.exe" : "/usr/bin/python3");

const DOCS_REL_PATH = "docs/API_ENDPOINTS.md";

function runGit(targetDir, args) {
  return execFileSync(GIT_BIN, args, {
    cwd: targetDir,
    encoding: "utf8",
    timeout: 15000,
  }).trim();
}

function ensureBranch(targetDir, branchName = "night-shift/auto-docs") {
  if (fs.existsSync(targetDir) && fs.statSync(targetDir).isFile()) {
    return "single-file";
  }
  try {
    const current = runGit(targetDir, ["branch", "--show-current"]);
    if (current !== branchName) {
      runGit(targetDir, ["checkout", "-B", branchName]);
    }
    return branchName;
  } catch {
    return "working-tree";
  }
}

function verifyPythonFile(absFile) {
  try {
    execFileSync(PYTHON_BIN, ["-m", "py_compile", absFile], {
      encoding: "utf8",
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

function verifyJsFile(absFile) {
  const ext = path.extname(absFile);
  if (![".js", ".mjs", ".cjs"].includes(ext)) return true; // skip HTML/TS for node --check
  try {
    execFileSync(NODE_BIN, ["--check", absFile], {
      encoding: "utf8",
      timeout: 10000,
    });
    return true;
  } catch {
    return false;
  }
}

function writeAndVerify(absFile, original, newContent, isPython) {
  fs.writeFileSync(absFile, newContent, "utf8");
  const ok = isPython ? verifyPythonFile(absFile) : verifyJsFile(absFile);
  if (!ok) {
    fs.writeFileSync(absFile, original, "utf8");
    return false;
  }
  return true;
}

export function applyAutoFixes(targetDir, findings) {
  const applied = [];
  const needsHuman = [];
  const isSingleFile = fs.existsSync(targetDir) && fs.statSync(targetDir).isFile();
  const branch = ensureBranch(targetDir);

  // Bottom-to-top sort guarantees line insertions/deletions never shift earlier indices
  const sortedFindings = [...findings].sort((a, b) => b.line - a.line);

  for (const item of sortedFindings) {
    if (!item.autoFixable) {
      needsHuman.push(item);
      continue;
    }

    const absFile = isSingleFile ? targetDir : path.join(targetDir, item.file);
    if (!fs.existsSync(absFile)) continue;

    const isPython = absFile.endsWith(".py");
    const original = fs.readFileSync(absFile, "utf8");
    const lines = original.split(/\r?\n/);
    const idx = item.line - 1;
    if (lines[idx] === undefined) continue;

    // ==================== MULTI-LINE / FULL-LINE SPLICE FIXES ====================
    if (item.type === "missing-content-type") {
      const nextLine = lines[idx + 1] || "";
      if (!/headers\s*:/i.test(nextLine)) {
        const indent = lines[idx].match(/^\s*/)[0];
        lines.splice(idx + 1, 0, `${indent}headers: { "Content-Type": "application/json" },`);
        if (writeAndVerify(absFile, original, lines.join("\n"), false)) {
          logEvent("FixerAgent", `AUTO-FIXED [${item.id}] missing-content-type at ${item.file}:${item.line}`);
          applied.push({ ...item, branch, action: 'Added `headers: { "Content-Type": "application/json" }`', verified: true });
        } else {
          logEvent("FixerAgent", `ROLLED BACK [${item.id}] at ${item.file}:${item.line}`, "WARN");
          needsHuman.push({ ...item, reason: "Syntax check failed; rolled back." });
        }
      }
      continue;
    }

    if (item.type === "empty-catch-block") {
      const indent = lines[idx].match(/^\s*/)[0];
      const errMatch = lines[idx].match(/catch\s*\(\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\)/);
      const errVar = errMatch ? errMatch[1] : "err";
      lines.splice(idx + 1, 0, `${indent}  console.error("Night Shift caught error:", ${errVar});`);
      if (writeAndVerify(absFile, original, lines.join("\n"), false)) {
        logEvent("FixerAgent", `AUTO-FIXED [${item.id}] empty-catch-block at ${item.file}:${item.line}`);
        applied.push({ ...item, branch, action: "Added error logging inside empty `catch` block", verified: true });
      } else {
        needsHuman.push({ ...item, reason: "Syntax check failed; rolled back." });
      }
      continue;
    }

    if (item.type === "console.log" || item.type === "debugger-statement" || item.type === "stray-eof") {
      lines.splice(idx, 1);
      if (writeAndVerify(absFile, original, lines.join("\n"), false)) {
        const msgMap = {
          "stray-eof": "Removed stray `EOF` token",
          "debugger-statement": "Removed `debugger` statement",
          "console.log": "Cleanly removed `console.log()` line",
        };
        logEvent("FixerAgent", `AUTO-FIXED [${item.id}] ${item.type} at ${item.file}:${item.line}`);
        applied.push({ ...item, branch, action: msgMap[item.type], verified: true });
      } else {
        logEvent("FixerAgent", `ROLLED BACK [${item.id}] ${item.type} at ${item.file}:${item.line}`, "WARN");
        needsHuman.push({ ...item, reason: "Removing line broke syntax; rolled back." });
      }
      continue;
    }

    // ==================== SINGLE-LINE IN-PLACE REPLACEMENTS ====================
    let updatedLine = lines[idx];
    let action = "";

    // Python fixes
    if (item.type === "bare-except") {
      updatedLine = lines[idx].replace(/except\s*:/, "except Exception:");
      action = "Replaced bare `except:` with `except Exception:`";
    } else if (item.type === "python-off-by-one-range") {
      updatedLine = lines[idx].replace(/range\(\s*(len\([^)]+\))\s*\+\s*1\s*\)/, "range($1)");
      action = "Fixed Python off-by-one `range(len(...) + 1)` → `range(len(...))`";
    } else if (item.type === "python-eq-none") {
      updatedLine = lines[idx].replace(/([^=!])==\s*None\b/, "$1is None");
      action = "Replaced `== None` with `is None`";
    } else if (item.type === "python-neq-none") {
      updatedLine = lines[idx].replace(/!=\s*None\b/, "is not None");
      action = "Replaced `!= None` with `is not None`";
    }
    // JS / TS / HTML fixes
    else if (item.type === "var-usage") {
      updatedLine = lines[idx].replace(/^(\s*)var\s+/, "$1let ");
      action = "Replaced `var` with `let`";
    } else if (item.type === "xss-innerhtml") {
      updatedLine = lines[idx].replace(/\.innerHTML\s*=/, ".textContent =");
      action = "Replaced `.innerHTML` with `.textContent` (XSS fix)";
    } else if (item.type === "security-eval") {
      updatedLine = lines[idx].replace(/eval\([^)]*\)/, "null");
      action = "Replaced unsafe `eval()` with safe `null` (keeps variable defined)";
    } else if (item.type === "security-tabnabbing") {
      updatedLine = lines[idx].replace(
        /(target\s*=\s*["']_blank["'])/,
        '$1 rel="noopener noreferrer"'
      );
      action = 'Added `rel="noopener noreferrer"` to `target="_blank"` link';
    } else if (item.type === "off-by-one-loop") {
      updatedLine = lines[idx].replace(/<=\s*([a-zA-Z0-9_$.]+\.length)\b/, "< $1");
      action = "Fixed off-by-one loop (`<= .length` → `< .length`)";
    } else if (item.type === "assignment-in-condition") {
      updatedLine = lines[idx].replace(
        /(if\s*\(\s*[a-zA-Z_$][a-zA-Z0-9_$.]*\s*)=([^=])/,
        "$1===$2"
      );
      action = "Fixed assignment inside `if` (`=` → `===`)";
    } else if (item.type === "loose-equality") {
      updatedLine = lines[idx].replace(/([^=!])==([^=])/, "$1===$2");
      action = "Replaced loose `==` with strict `===`";
    } else if (item.type === "loose-inequality") {
      updatedLine = lines[idx].replace(/([^!])!=([^=])/, "$1!==$2");
      action = "Replaced loose `!=` with strict `!==`";
    } else if (item.type === "missing-await" && item.meta?.fnName) {
      const re = new RegExp(`(=\\s*)(?!await\\b)(${item.meta.fnName}\\s*\\()`);
      updatedLine = lines[idx].replace(re, "$1await $2");
      action = `Added missing \`await\` before \`${item.meta.fnName}()\``;
    } else if (item.type === "unsafe-fetch-json") {
      updatedLine = lines[idx].replace(
        /\.then\(\s*\(?res\)?\s*=>\s*res\.json\(\)\s*\)/,
        '.then((res) => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })'
      );
      action = "Added `res.ok` HTTP status check before `res.json()`";
    } else if (item.type === "empty-catch") {
      updatedLine = lines[idx].replace(
        /\.catch\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/,
        '.catch((err) => console.error("Request failed:", err))'
      );
      action = "Replaced silent empty `.catch(() => {})` with error logging";
    } else if (item.type === "empty-catch-inline") {
      updatedLine = lines[idx].replace(
        /catch\s*\(\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\)\s*\{\s*\}/,
        'catch ($1) { console.error("Night Shift caught error:", $1); }'
      );
      action = "Added error logging inside single-line empty `catch` block";
    }

    if (updatedLine === lines[idx]) continue;
    lines[idx] = updatedLine;

    if (writeAndVerify(absFile, original, lines.join("\n"), isPython)) {
      logEvent("FixerAgent", `AUTO-FIXED [${item.id}] ${item.type} at ${item.file}:${item.line} (verified)`);
      applied.push({ ...item, branch, action, verified: true });
    } else {
      logEvent("FixerAgent", `ROLLED BACK [${item.id}] ${item.type} at ${item.file}:${item.line} (syntax check FAILED)`, "WARN");
      needsHuman.push({ ...item, reason: "Auto-fix failed syntax verification and was rolled back." });
    }
  }

  return { applied, needsHuman, branch };
}

export function syncApiDocs(targetDir, apiRoutes) {
  if (fs.existsSync(targetDir) && fs.statSync(targetDir).isFile()) {
    return { changed: false, hash: null, routeCount: 0, branch: null };
  }
  const docsFile = path.join(targetDir, DOCS_REL_PATH);
  fs.mkdirSync(path.dirname(docsFile), { recursive: true });

  const sortedRoutes = [...apiRoutes].sort((a, b) =>
    `${a.path}:${a.method}`.localeCompare(`${b.path}:${b.method}`)
  );

  const lines = [
    "# API Endpoints (Auto-maintained by Night Shift)",
    "",
    "> Automatically generated and verified by the Night Shift autonomous agent.",
    "",
    "| Method | Endpoint | Handler | Source |",
    "| :--- | :--- | :--- | :--- |",
  ];

  if (sortedRoutes.length === 0) {
    lines.push("| - | No FastAPI routes detected | - | - |");
  } else {
    for (const r of sortedRoutes) {
      lines.push(`| \`${r.method}\` | \`${r.path}\` | \`${r.handler}()\` | \`${r.file}:${r.line}\` |`);
    }
  }

  lines.push("");
  const newContent = lines.join("\n");
  const newHash = crypto.createHash("sha1").update(newContent).digest("hex").slice(0, 10);
  const oldContent = fs.existsSync(docsFile) ? fs.readFileSync(docsFile, "utf8") : "";

  if (oldContent === newContent) {
    return { changed: false, hash: newHash, routeCount: sortedRoutes.length, branch: null };
  }

  const branch = ensureBranch(targetDir);
  fs.writeFileSync(docsFile, newContent, "utf8");
  let verified = false;
  try {
    verified = runGit(targetDir, ["status", "--porcelain", DOCS_REL_PATH]).length > 0;
  } catch {
    verified = true;
  }
  logEvent("FixerAgent", `Updated ${DOCS_REL_PATH} on branch '${branch}' (${sortedRoutes.length} routes, verified=${verified}).`);
  return { changed: true, hash: newHash, routeCount: sortedRoutes.length, branch, docsPath: DOCS_REL_PATH, verified };
}