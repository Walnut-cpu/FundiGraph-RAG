import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { rootDir } from "./server/config.mjs";
import { ensureDataStore, ensureBootstrapAdmin } from "./server/store.mjs";
import { handleApi } from "./server/api.mjs";

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || "0.0.0.0";
const root = rootDir;

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

const BLOCKED_PREFIXES = ["data", "vendor", "server", "node_modules", "outputs", ".git", ".agents", ".cursor"];

function getLanUrls() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === "IPv4" && !entry.internal) {
        addresses.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return addresses;
}

function sendError(response, statusCode, message) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify({ message }));
}

const server = http.createServer((request, response) => {
  let requestPath;
  let url;
  try {
    url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
    requestPath = decodeURIComponent(url.pathname);
  } catch {
    sendError(response, 400, "非法的请求地址");
    return;
  }

  if (requestPath.startsWith("/api/")) {
    handleApi(request, requestPath, response, url).catch((error) => {
      const statusCode = Number(error?.statusCode) >= 400 && Number(error?.statusCode) < 600 ? Number(error.statusCode) : 502;
      if (statusCode >= 500) {
        console.error(`[api] ${request.method} ${requestPath} ->`, error.message);
      }
      if (!response.headersSent) {
        sendError(response, statusCode, error.message || "API request failed");
      } else {
        response.end();
      }
    });
    return;
  }

  const relativePath = requestPath === "/" ? "index.html" : requestPath.replace(/^\/+/, "");
  const filePath = path.resolve(root, relativePath);

  if (!filePath.startsWith(root + path.sep)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  const topFolder = relativePath.split("/")[0].toLowerCase();
  const blocked =
    BLOCKED_PREFIXES.includes(topFolder) ||
    /\.(mjs|log|ps1|bat|vbs|py|md|ndjson)$/i.test(relativePath) ||
    /^(package(-lock)?\.json|hpo_.*\.json)$/i.test(relativePath);
  if (blocked) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }

  fs.stat(filePath, (error, stats) => {
    if (error || !stats.isFile()) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    response.writeHead(200, {
      "Content-Type": mimeTypes[extension] || "application/octet-stream",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "SAMEORIGIN",
      "Referrer-Policy": "same-origin"
    });
    fs.createReadStream(filePath).pipe(response);
  });
});

ensureDataStore()
  .then(() => ensureBootstrapAdmin())
  .then((admin) => {
    if (admin) {
      console.log(`Bootstrap admin ready: ${admin.username}`);
    }
    server.listen(port, host, () => {
      console.log(`FundiGraph Studio running at http://localhost:${port}`);
      for (const lanUrl of getLanUrls()) {
        console.log(`LAN access: ${lanUrl}`);
      }
    });
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
