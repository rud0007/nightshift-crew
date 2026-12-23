import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { logEvent } from "../logger.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "runs",
  "state",
  "dist",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "coverage",
]);

const IGNORED_FILES = new Set(["scannerAgent.js", "fixerAgent.js", "logger.js"]);
const CODE_EXTENSIONS = new Set([".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".py", ".html", ".sql"]);

function collectFiles(targetPath, results = []) {
  if (!fs.existsSync(targetPath)) return results;

  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    if (
      CODE_EXTENSIONS.has(path.extname(targetPath)) &&
      !IGNORED_FILES.has(path.basename(targetPath))
    ) {
      results.push(targetPath);
    }
    return results;
  }

  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, results);
    } else if (
      CODE_EXTENSIONS.has(path.extname(entry.name)) &&
      !IGNORED_FILES.has(entry.name)
    ) {
      results.push(fullPath);
    }
  }
  return results;
}

function makeId(key) {
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 10);
}

function addFinding(findings, { relPath, lineNum, type, autoFixable, snippet, meta, severity = "medium" }) {
  findings.push({
    id: makeId(`${relPath}:${lineNum}:${type}:${snippet.slice(0, 20)}`),
    file: relPath,
    line: lineNum,
    type,
    severity,
    autoFixable,
    snippet,
    ...(meta ? { meta } : {}),
  });
}

function findAsyncFunctionNames(lines) {
  const names = new Set();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    // Standard: async function foo()
    const asyncMatch = trimmed.match(/^(?:export\s+)?async\s+function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/);
    if (asyncMatch) names.add(asyncMatch[1]);

    // Arrow: const foo = async () =>
    const arrowMatch = trimmed.match(
      /^(?:export\s+)?(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*async\s*(?:\([^)]*\)|[a-zA-Z_$][a-zA-Z0-9_$]*)\s*=>/
    );
    if (arrowMatch) names.add(arrowMatch[1]);

    // Normal function that returns a Promise directly
    const fnMatch = trimmed.match(/^(?:export\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/);
    if (fnMatch) {
      const bodyWindow = lines.slice(i, i + 10).join(" ");
      if (/\breturn\s+(?:new\s+)?Promise\b/.test(bodyWindow)) {
        names.add(fnMatch[1]);
      }
    }
  }
  return names;
}

function isInsideEmptyCatchBlock(lines, startIndex) {
  let i = startIndex + 1;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === "}") return i;
    if (t === "" || t.startsWith("//") || t.startsWith("/*") || t.startsWith("*")) {
      i++;
      continue;
    }
    return -1;
  }
  return -1;
}

export function runScannerAgent(targetDir) {
  logEvent("ScannerAgent", `Scanning target directory: ${targetDir}`);
  const files = collectFiles(targetDir);
  const findings = [];
  const apiRoutes = [];

  for (const file of files) {
    const isSingleFile = fs.statSync(targetDir).isFile();
    const relPath = isSingleFile
      ? path.basename(file)
      : path.relative(targetDir, file).replace(/\\/g, "/");
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const ext = path.extname(file);
    const isPython = ext === ".py";
    const isSQL = ext === ".sql";
    const isJS = [".js", ".ts", ".jsx", ".tsx", ".mjs", ".cjs", ".html"].includes(ext);
    const asyncFns = isJS ? findAsyncFunctionNames(lines) : new Set();

    lines.forEach((content, index) => {
      const lineNum = index + 1;
      const trimmed = content.trim();
      if (!trimmed) return;

      // ==================== 1. PYTHON RULES ====================
      if (isPython) {
        const isPyComment = trimmed.startsWith("#");

        // FastAPI / Flask route discovery
        const routeMatch = trimmed.match(
          /^@(?:app|router)\.(get|post|put|delete|patch)\(\s*["']([^"']+)["']/
        );
        if (routeMatch) {
          const method = routeMatch[1].toUpperCase();
          const routePath = routeMatch[2];
          const nextLine = (lines[index + 1] || "").trim();
          const defMatch = nextLine.match(/^(?:async\s+)?def\s+([a-zA-Z0-9_]+)\s*\(/);
          apiRoutes.push({
            method,
            path: routePath,
            handler: defMatch ? defMatch[1] : "handler",
            file: relPath,
            line: lineNum,
          });
        }

        if (!isPyComment) {
          // Bare except:
          if (/^except\s*:\s*(#.*)?$/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "bare-except", severity: "high",
              autoFixable: true, snippet: trimmed,
            });
          }

          // Off-by-one: for i in range(len(x) + 1):
          if (/for\s+\w+\s+in\s+range\(\s*len\([^)]+\)\s*\+\s*1\s*\)\s*:/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "python-off-by-one-range", severity: "high",
              autoFixable: true, snippet: trimmed,
            });
          }

          // Identity check against literal: == None / != None
          if (/[^=!]==\s*None\b/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "python-eq-none", severity: "low",
              autoFixable: true, snippet: trimmed,
            });
          }
          if (/!=\s*None\b/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "python-neq-none", severity: "low",
              autoFixable: true, snippet: trimmed,
            });
          }

          // Mutable default argument: def foo(a=[]) or def foo(a={}):
          if (/^def\s+\w+\([^)]*=\s*(\[\]|\{\})/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "python-mutable-default", severity: "high",
              autoFixable: false, snippet: trimmed,
            });
          }

          // Security: eval(), exec(), pickle.loads()
          if (/\b(eval|exec)\s*\(/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "security-eval-py", severity: "critical",
              autoFixable: false, snippet: trimmed,
            });
          }
          if (/pickle\.loads?\s*\(/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "security-pickle", severity: "critical",
              autoFixable: false, snippet: trimmed,
            });
          }

          // Security: subprocess shell=True
          if (/shell\s*=\s*True/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "security-shell-true", severity: "critical",
              autoFixable: false, snippet: trimmed,
            });
          }

          // SQL Injection risk: f-string inside execute()
          if (/\.execute\(\s*f["']/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "security-sqli-py", severity: "critical",
              autoFixable: false, snippet: trimmed,
            });
          }

          // Debug print()
          if (/^print\(/.test(trimmed)) {
            addFinding(findings, {
              relPath, lineNum, type: "debug-print", severity: "low",
              autoFixable: false, snippet: trimmed,
            });
          }
        }
      }

      // ==================== 2. JS / TS / HTML RULES ====================
      const isCommented =
        trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*");

      if (isJS && !isCommented) {
        // Stray EOF marker
        if (index === lines.length - 1 && trimmed === "EOF") {
          addFinding(findings, {
            relPath, lineNum, type: "stray-eof", severity: "high",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Legacy var -> let
        if (/^var\s+/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "var-usage", severity: "low",
            autoFixable: true, snippet: trimmed,
          });
        }

        // XSS: innerHTML / outerHTML -> textContent
        if (/\.innerHTML\s*=/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "xss-innerhtml", severity: "critical",
            autoFixable: true, snippet: trimmed,
          });
        }
        if (/\.outerHTML\s*=/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "xss-outerhtml", severity: "critical",
            autoFixable: false, snippet: trimmed,
          });
        }

        // Security: eval(), new Function(), document.write()
        if (/\beval\s*\(/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-eval", severity: "critical",
            autoFixable: true, snippet: trimmed,
          });
        }
        if (/new\s+Function\s*\(/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-new-function", severity: "critical",
            autoFixable: false, snippet: trimmed,
          });
        }
        if (/document\.write\s*\(/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-document-write", severity: "high",
            autoFixable: false, snippet: trimmed,
          });
        }

        // Security: target="_blank" without rel="noopener"
        if (/target\s*=\s*["']_blank["']/.test(trimmed) && !/rel\s*=/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-tabnabbing", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Security: SQL string concatenation risk
        if (/(SELECT|INSERT|UPDATE|DELETE)\b.*\+\s*[a-zA-Z_$]/i.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-sqli-js", severity: "critical",
            autoFixable: false, snippet: trimmed,
          });
        }

        // Runtime: Off-by-one loop (i <= arr.length)
        if (/for\s*\(.*<=\s*[a-zA-Z0-9_$.]+\.length\b/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "off-by-one-loop", severity: "high",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Logic: Assignment inside if condition: if (x = "SAVE10")
        if (/if\s*\(\s*[a-zA-Z_$][a-zA-Z0-9_$.]*\s*=\s*[^=]/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "assignment-in-condition", severity: "high",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Logic: Loose equality == / !=
        if (/[^=!]==[^=]/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "loose-equality", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }
        if (/[^!]!=[^=]/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "loose-inequality", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Async: Missing 'await' on async or Promise-returning function calls
        for (const fnName of asyncFns) {
          const callRegex = new RegExp(`=\\s*(?!await\\b)(${fnName}\\s*\\()`);
          if (callRegex.test(trimmed) && !trimmed.startsWith("async function")) {
            addFinding(findings, {
              relPath, lineNum, type: "missing-await", severity: "high",
              autoFixable: true, snippet: trimmed, meta: { fnName },
            });
          }
        }

        // Fetch API: missing Content-Type header on POST/PUT/PATCH
        if (/method\s*:\s*["'](POST|PUT|PATCH)["']\s*,?\s*$/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "missing-content-type", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Fetch API: missing res.ok check before res.json()
        if (/\.then\(\s*\(?res\)?\s*=>\s*res\.json\(\)\s*\)/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "unsafe-fetch-json", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Error Handling: empty .catch(() => {})
        if (/\.catch\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "empty-catch", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Error Handling: single-line empty catch (e) {}
        if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "empty-catch-inline", severity: "medium",
            autoFixable: true, snippet: trimmed,
          });
        } else if (/^(\}\s*)?catch\s*(\([^)]*\))?\s*\{\s*$/.test(trimmed)) {
          // Multi-line empty catch block
          const closeIdx = isInsideEmptyCatchBlock(lines, index);
          if (closeIdx !== -1) {
            addFinding(findings, {
              relPath, lineNum, type: "empty-catch-block", severity: "medium",
              autoFixable: true, snippet: trimmed,
            });
          }
        }

        // Hygiene: debugger statement & console.log
        if (/^debugger\s*;?$/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "debugger-statement", severity: "low",
            autoFixable: true, snippet: trimmed,
          });
        }
        if (/console\.log\(/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "console.log", severity: "low",
            autoFixable: true, snippet: trimmed,
          });
        }

        // Performance/Security: string argument in setTimeout/setInterval
        if (/(setTimeout|setInterval)\(\s*["'`]/.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "security-timer-string", severity: "high",
            autoFixable: false, snippet: trimmed,
          });
        }
      }

      // ==================== 3. SQL RULES ====================
      if (isSQL && !trimmed.startsWith("--")) {
        if (/^\s*SELECT\s+\*\s+FROM\b/i.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "sql-select-star", severity: "low",
            autoFixable: false, snippet: trimmed,
          });
        }
        if (/^\s*DELETE\s+FROM\b/i.test(trimmed) && !/\bWHERE\b/i.test(trimmed)) {
          addFinding(findings, {
            relPath, lineNum, type: "sql-delete-no-where", severity: "critical",
            autoFixable: false, snippet: trimmed,
          });
        }
      }

      // ==================== 4. UNIVERSAL SECURITY & HYGIENE ====================
      // Hardcoded secrets / API keys
      if (/(api_?key|secret|password|auth_?token)\s*[:=]\s*["'][^"']{8,}["']/i.test(trimmed)) {
        addFinding(findings, {
          relPath, lineNum, type: "hardcoded-secret", severity: "critical",
          autoFixable: false, snippet: trimmed.replace(/(["'])[^"']{8,}(["'])/, "$1***REDACTED***$2"),
        });
      }

      // Hardcoded localhost URLs
      if (/https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(trimmed)) {
        addFinding(findings, {
          relPath, lineNum, type: "hardcoded-localhost", severity: "low",
          autoFixable: false, snippet: trimmed,
        });
      }

      // TODO / FIXME / HACK
      if (/\b(TODO|FIXME|HACK|XXX)\b/.test(trimmed)) {
        addFinding(findings, {
          relPath, lineNum, type: "TODO/FIXME", severity: "info",
          autoFixable: false, snippet: trimmed,
        });
      }
    });
  }

  logEvent(
    "ScannerAgent",
    `Scanned ${files.length} file(s): ${apiRoutes.length} route(s), ${findings.length} finding(s).`
  );

  return { filesScanned: files.length, apiRoutes, findings };
}