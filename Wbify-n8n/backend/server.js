import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import archiver from "archiver";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 5001;

/* ===============================
   CONFIG
================================ */
const N8N_WEBHOOK =
  process.env.N8N_WEBHOOK ||
  "http://localhost:5678/webhook/webify-generate";

// Retry configuration
const RETRY_CONFIG = {
  maxRetries: 5,
  baseDelayMs: 65000,     // 65 seconds on rate limit
  shortDelayMs: 3000,     // 3 seconds on general errors
  timeoutMs: 180000,      // 3 minute fetch timeout per attempt
};

/* ===============================
   RETRY FETCH HELPER
================================ */
async function fetchWithRetry(url, options, attempt = 1) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RETRY_CONFIG.timeoutMs);

  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timer);

    // Rate limited by n8n or upstream
    if (res.status === 429) {
      if (attempt > RETRY_CONFIG.maxRetries) {
        throw new Error(`Rate limit hit after ${attempt} attempts.`);
      }
      console.warn(`⚠️  Rate limited (429). Retry ${attempt}/${RETRY_CONFIG.maxRetries} in ${RETRY_CONFIG.baseDelayMs / 1000}s...`);
      await sleep(RETRY_CONFIG.baseDelayMs);
      return fetchWithRetry(url, options, attempt + 1);
    }

    // Server errors — retry with shorter delay
    if (res.status >= 500 && res.status < 600) {
      if (attempt > RETRY_CONFIG.maxRetries) {
        throw new Error(`Server error ${res.status} after ${attempt} attempts.`);
      }
      console.warn(`⚠️  Server error ${res.status}. Retry ${attempt}/${RETRY_CONFIG.maxRetries} in ${RETRY_CONFIG.shortDelayMs / 1000}s...`);
      await sleep(RETRY_CONFIG.shortDelayMs);
      return fetchWithRetry(url, options, attempt + 1);
    }

    return res;

  } catch (err) {
    clearTimeout(timer);

    const isRetryable =
      err.name === "AbortError" ||
      err.code === "ECONNRESET" ||
      err.code === "ETIMEDOUT" ||
      err.message?.includes("rate_limit");

    if (isRetryable && attempt <= RETRY_CONFIG.maxRetries) {
      const delay = err.message?.includes("rate_limit")
        ? RETRY_CONFIG.baseDelayMs
        : RETRY_CONFIG.shortDelayMs;
      console.warn(`⚠️  Retryable error: ${err.message}. Retry ${attempt}/${RETRY_CONFIG.maxRetries} in ${delay / 1000}s...`);
      await sleep(delay);
      return fetchWithRetry(url, options, attempt + 1);
    }

    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ===============================
   PARSE N8N RESPONSE
================================ */
function parseN8nResponse(data) {
  // n8n returns array of items
  const item = Array.isArray(data) ? data[0] : data;

  // Already has files array (new workflow format)
  if (item?.files && Array.isArray(item.files)) {
    return {
      framework: item.framework || "html",
      projectName: sanitizeProjectName(item.projectName || "webify-project"),
      files: item.files,
    };
  }

  // Legacy single html field
  if (item?.html) {
    return {
      framework: "html",
      projectName: "webify-project",
      files: [{ path: "index.html", content: cleanHTML(item.html) }],
    };
  }

  // Raw string content
  if (typeof item === "string") {
    return {
      framework: "html",
      projectName: "webify-project",
      files: [{ path: "index.html", content: cleanHTML(item) }],
    };
  }

  // Try to find html/files at root
  if (data?.files) {
    return {
      framework: data.framework || "html",
      projectName: sanitizeProjectName(data.projectName || "webify-project"),
      files: data.files,
    };
  }

  throw new Error("Could not parse n8n response: unrecognized structure.");
}

/* ===============================
   HELPERS
================================ */
function cleanHTML(output) {
  if (!output) return "<h1>No Output</h1>";
  const start = output.indexOf("<!DOCTYPE html");
  if (start !== -1) return output.slice(start);
  const htmlStart = output.indexOf("<html");
  if (htmlStart !== -1) return output.slice(htmlStart);
  return output;
}

function sanitizeProjectName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 50) || "webify-project";
}

function getPreviewFile(files, framework) {
  // For HTML projects, find index.html
  const index = files.find(
    (f) => f.path === "index.html" || f.path.endsWith("/index.html")
  );
  if (index) return index.path;

  // For React/Vue/Angular — look for App file
  const app = files.find(
    (f) =>
      f.path === "App.jsx" ||
      f.path === "App.tsx" ||
      f.path === "App.vue" ||
      f.path === "src/App.jsx" ||
      f.path === "src/App.tsx"
  );
  if (app) return app.path;

  // Fallback: first file
  return files[0]?.path || "index.html";
}

/* ===============================
   CALL N8N WITH RETRY
================================ */
async function callN8n(prompt, framework = "html", attempt = 1) {
  console.log(`🚀 Calling n8n (attempt ${attempt})...`);

  const res = await fetchWithRetry(
    N8N_WEBHOOK,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, framework, retryCount: attempt - 1 }),
    },
    1
  );

  if (!res.ok) {
    throw new Error(`n8n responded with HTTP ${res.status}`);
  }

  const data = await res.json();
  console.log("📦 Raw n8n response keys:", Object.keys(Array.isArray(data) ? data[0] : data));

  return parseN8nResponse(data);
}

/* ===============================
   WRITE FILES TO DISK
================================ */
function writeProjectFiles(projectDir, files) {
  // Clean up old project dir
  if (fs.existsSync(projectDir)) {
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
  fs.mkdirSync(projectDir, { recursive: true });

  for (const file of files) {
    if (!file.path || file.content === undefined) continue;

    // Normalize path — strip leading slashes
    const safePath = file.path.replace(/^[/\\]+/, "");
    const fullPath = path.join(projectDir, safePath);

    // Ensure subdirectory exists
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });

    fs.writeFileSync(fullPath, file.content, "utf-8");
    console.log(`  ✅ Written: ${safePath}`);
  }
}

/* ===============================
   ZIP PROJECT
================================ */
async function zipProject(projectDir, zipPath) {
  const output = fs.createWriteStream(zipPath);
  const archive = archiver("zip", { zlib: { level: 9 } });

  archive.pipe(output);
  archive.directory(projectDir, false);

  await new Promise((resolve, reject) => {
    output.on("close", resolve);
    archive.on("error", reject);
    archive.finalize();
  });
}

/* ===============================
   GENERATE PROJECT (MAIN)
================================ */
async function generateProject(prompt, framework = "html") {
  const parsed = await callN8n(prompt, framework);

  console.log(`\n📂 Project: ${parsed.projectName} (${parsed.framework})`);
  console.log(`📄 Files (${parsed.files.length}):`);
  parsed.files.forEach((f) => console.log(`   - ${f.path}`));

  const projectDir = path.join(__dirname, "generated", parsed.projectName);
  writeProjectFiles(projectDir, parsed.files);

  const zipPath = `${projectDir}.zip`;
  await zipProject(projectDir, zipPath);

  const previewFile = getPreviewFile(parsed.files, parsed.framework);

  return {
    framework: parsed.framework,
    projectName: parsed.projectName,
    files: parsed.files.map((f) => ({
      path: f.path,
      content: f.content,
    })),
    downloadPath: `/${parsed.projectName}.zip`,
    previewPath: `/${parsed.projectName}/${previewFile}`,
    fileCount: parsed.files.length,
  };
}

/* ===============================
   API ROUTES
================================ */

// Main generation endpoint
app.post("/generate", async (req, res) => {
  try {
    const { prompt, framework = "html" } = req.body;

    if (!prompt || typeof prompt !== "string" || prompt.trim().length === 0) {
      return res.status(400).json({ success: false, error: "A non-empty prompt is required." });
    }

    console.log(`\n===================================`);
    console.log(`📝 Prompt: ${prompt.slice(0, 100)}...`);
    console.log(`🛠  Framework: ${framework}`);
    console.log(`===================================`);

    const result = await generateProject(prompt.trim(), framework);

    res.json({ success: true, ...result });

  } catch (err) {
    console.error("❌ /generate error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Serve generated projects
app.use(express.static(path.join(__dirname, "generated")));

// Serve frontend (if present)
const frontendDir = path.join(__dirname, "../frontend");
if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir));
}

/* ===============================
   START SERVER
================================ */
app.listen(PORT, () => {
  console.log("=================================");
  console.log("🚀 Webify Pro Server");
  console.log(`🌐 http://localhost:${PORT}`);
  console.log(`🔗 n8n Webhook: ${N8N_WEBHOOK}`);
  console.log(`🔄 Max retries: ${RETRY_CONFIG.maxRetries}`);
  console.log("=================================");
});
