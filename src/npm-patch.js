const fs = require("fs");
const path = require("path");
const os = require("os");
const { execSync, execFileSync } = require("child_process");
const {
  findKimiConfigPath,
  resolveRenameModelInfo,
} = require("./kimi-config");
const { findExecutablesInPath } = require("./paths");

// 标记常量
const SCRIPT_INJECTION = '<script src="/kimi-renamer.js"></script>';
const CSP_SEARCH_PATTERN = 'CONTENT_SECURITY_POLICY = "default-src \'self\';';
const CSP_REPLACE_TARGET = 'CONTENT_SECURITY_POLICY = "default-src \'self\'; connect-src * \'self\' data: blob:;';
const ROUTE_HOOK_TARGET = 'registerConfigRoutes(apiV1, core);';
const BACKEND_ROUTE_MARKER = '/* __KIMI_RENAMER_PROXY_ROUTE__ */';
const BACKEND_ROUTE_END = '/* __KIMI_RENAMER_PROXY_ROUTE_END__ */';
const BACKEND_ROUTE_CODE = `
	/* __KIMI_RENAMER_PROXY_ROUTE__ */
	{
		const renameConfig = __SERVER_CONFIG_PLACEHOLDER__;
		apiV1.post("/custom-renamer/generate", async (req, reply) => {
			try {
				const { prompt } = req.body || {};
				if (typeof prompt !== "string" || !prompt.trim()) {
					return reply.code(400).send({ error: "prompt 必须为非空字符串" });
				}
				const { model, endpoint, apiKey, systemPrompt, temperature, maxTokens } = renameConfig;
				const authHeader = apiKey.startsWith("Bearer ") ? apiKey : \`Bearer \${apiKey}\`;
				const fetchRes = await fetch(endpoint, {
					method: "POST",
					redirect: "error",
					signal: AbortSignal.timeout(30000),
				headers: {
					"Content-Type": "application/json",
					...(authHeader ? { "Authorization": authHeader } : {})
				},
				body: JSON.stringify({
					model: model,
					messages: [
						{ role: "system", content: systemPrompt },
						{ role: "user", content: (prompt || "").slice(0, 800) }
					],
					temperature: typeof temperature === "number" ? temperature : 0.2,
					max_tokens: typeof maxTokens === "number" ? maxTokens : 1024
				})
			});
			if (!fetchRes.ok) {
					return reply.code(502).send({ error: \`大模型接口响应异常 (\${fetchRes.status})\` });
			}
			const data = await fetchRes.json();
			const rawField = data?.choices?.[0]?.message?.content || "";
			let rawContent = Array.isArray(rawField) ? rawField.map((p) => p?.text || "").join("") : String(rawField);
			let title = rawContent.replace(/<think>[\\s\\S]*?<\\/think>/gi, "").trim();
			title = title.replace(/^[\\"'“‘《【\\s]+/, "").replace(/[\\"'”’》】\\s]+$/, "").replace(/[\\r\\n]+/g, "").trim();
			if (!title) return reply.code(500).send({ error: "大模型返回了空标题" });
			reply.send({ code: 0, title });
		} catch (err) {
				reply.code(502).send({ error: "模型请求失败，请检查服务端模型配置与网络" });
			}
		});
	}
	/* __KIMI_RENAMER_PROXY_ROUTE_END__ */`;

function removeBackendRoute(content) {
  const start = content.indexOf(BACKEND_ROUTE_MARKER);
  if (start === -1) return content;
  const endMarker = `\n\t${BACKEND_ROUTE_END}`;
  const end = content.indexOf(endMarker, start);
  if (end === -1) {
    throw new Error("检测到旧版或不完整的代理补丁，请先使用原版备份还原后重新应用");
  }
  return content.slice(0, start) + content.slice(end + endMarker.length);
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (err) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(err.code)) return false;
    throw err;
  }
}

function getWebAssetsDir(kimiDir) {
  if (!kimiDir) return null;
  for (const name of ["web-dist", "dist-web"]) {
    const dir = path.join(kimiDir, name);
    if (isFile(path.join(dir, "index.html"))) return dir;
  }
  return null;
}

function isValidKimiDir(dirPath) {
  return !!dirPath && isFile(path.join(dirPath, "dist", "main.mjs")) && !!getWebAssetsDir(dirPath);
}

/**
 * 跨平台智能查找 npm 安装形态的 kimi-code 根目录
 */
function findKimiCodePath(customPath) {
  if (customPath) {
    const resolved = path.resolve(customPath);
    if (isValidKimiDir(resolved)) return resolved;
    throw new Error(`指定的路径不是有效的 npm 安装 kimi-code 目录: ${resolved}`);
  }

  const isWin = process.platform === "win32";
  const packageAt = (root) => path.join(root, "node_modules", "@moonshot-ai", "kimi-code");
  const packageAtPrefix = (prefix) => packageAt(isWin ? prefix : path.join(prefix, "lib"));

  // 优先匹配 PATH 上实际运行的 kimi，而不是另一个 Node 版本的 npm 全局目录。
  for (const binPath of findExecutablesInPath("kimi")) {
    const binDir = path.dirname(binPath);
    const candidates = [packageAt(binDir)];
    try {
      const realDir = path.dirname(fs.realpathSync(binPath));
      candidates.push(path.resolve(realDir, ".."));
    } catch (err) {
      // 继续检查启动器旁的安装目录
    }
    if (!isWin) candidates.push(packageAt(path.resolve(binDir, "..", "lib")));
    const dir = candidates.find(isValidKimiDir);
    if (dir) return fs.realpathSync(dir);
  }

  const npmOptions = { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] };
  try {
    const root = (isWin
      ? execSync("npm.cmd root -g", npmOptions)
      : execFileSync("npm", ["root", "-g"], npmOptions)).trim();
    if (path.isAbsolute(root)) {
      const dir = path.join(root, "@moonshot-ai", "kimi-code");
      if (isValidKimiDir(dir)) return fs.realpathSync(dir);
    }
  } catch (err) {
    // npm 不可用时仍可从前缀和 Node 所在目录定位
  }

  const prefix = process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX;
  const candidates = [];
  if (prefix && path.isAbsolute(prefix)) candidates.push(packageAtPrefix(prefix));
  if (isWin) {
    if (process.env.APPDATA) candidates.push(packageAt(path.join(process.env.APPDATA, "npm")));
    candidates.push(packageAt(path.dirname(process.execPath)));
  } else {
    candidates.push(
      packageAtPrefix(path.resolve(path.dirname(process.execPath), "..")),
      packageAtPrefix(path.join(os.homedir(), ".local")),
      packageAtPrefix("/usr/local"),
      packageAtPrefix("/usr")
    );
  }
  const dir = candidates.find(isValidKimiDir);
  return dir ? fs.realpathSync(dir) : null;
}

/**
 * 检查当前 npm 模式补丁状态
 */
function checkStatus(kimiDir) {
  const webDir = getWebAssetsDir(kimiDir);
  if (!webDir) throw new Error("目标目录缺少 web-dist/index.html 或 dist-web/index.html");
  const mainMjs = path.join(kimiDir, "dist", "main.mjs");
  const indexHtml = path.join(webDir, "index.html");
  const renamerJs = path.join(webDir, "kimi-renamer.js");
  const htmlBak = path.join(webDir, "index.html.renamer.bak");
  const mainBak = path.join(kimiDir, "dist", "main.mjs.renamer.bak");

  const isRenamerJsPresent = fs.existsSync(renamerJs);
  const htmlContent = fs.existsSync(indexHtml) ? fs.readFileSync(indexHtml, "utf8") : "";
  const isHtmlPatched = htmlContent.includes(SCRIPT_INJECTION);

  const mainContent = fs.existsSync(mainMjs) ? fs.readFileSync(mainMjs, "utf8") : "";
  const isCspPatched = mainContent.includes("connect-src * 'self'");
  const isProxyPatched = mainContent.includes(BACKEND_ROUTE_MARKER) && mainContent.includes(BACKEND_ROUTE_END);

  const hasBackup = fs.existsSync(htmlBak) && fs.existsSync(mainBak);

  return {
    targetDir: kimiDir,
    isFullyPatched: isRenamerJsPresent && isHtmlPatched && isProxyPatched,
    isRenamerJsPresent,
    isHtmlPatched,
    isCspPatched,
    isProxyPatched,
    hasBackup,
  };
}

/**
 * 应用 npm 模式补丁（前端脚本 + 服务端同源代理路由）
 */
function applyPatch(kimiDir, options = {}) {
  const distWebDir = getWebAssetsDir(kimiDir);
  if (!distWebDir) throw new Error("目标目录缺少 web-dist/index.html 或 dist-web/index.html");
  const distDir = path.join(kimiDir, "dist");
  const indexHtml = path.join(distWebDir, "index.html");
  const mainMjs = path.join(distDir, "main.mjs");
  const renamerJs = path.join(distWebDir, "kimi-renamer.js");
  const htmlBak = path.join(distWebDir, "index.html.renamer.bak");
  const mainBak = path.join(distDir, "main.mjs.renamer.bak");

  let modelInfo;
  if (options && options.endpoint) {
    modelInfo = options;
  } else {
    const configPath = (options && options.configPath) || findKimiConfigPath();
    if (!configPath) {
      throw new Error("未能定位到系统的 Kimi Code 配置文件 (config.toml)");
    }
    modelInfo = resolveRenameModelInfo(configPath, options.modelId);
  }

  if (!isValidKimiDir(kimiDir)) throw new Error("目标目录缺少 Kimi Code Web 核心文件");
  const endpoint = new URL(modelInfo.endpoint);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
    throw new Error("模型 Endpoint 必须为不含账户信息的 HTTP(S) 地址");
  }
  if (typeof modelInfo.apiKey !== "string" || !modelInfo.apiKey.trim()) {
    throw new Error("重命名模型需要显式 api_key 或 api_key_env，不能使用 Web 会话凭证调用模型");
  }

  let htmlContent = fs.readFileSync(indexHtml, "utf8");
  let mainContent = fs.readFileSync(mainMjs, "utf8");
  if ((!fs.existsSync(htmlBak) && htmlContent.includes(SCRIPT_INJECTION)) ||
      (!fs.existsSync(mainBak) && mainContent.includes(BACKEND_ROUTE_MARKER))) {
    throw new Error("已安装补丁但缺少原版备份，请先 unpatch 再重新应用");
  }
  if (!htmlContent.includes(SCRIPT_INJECTION) && !htmlContent.includes("</head>")) {
    throw new Error("不兼容的 index.html：缺少脚本注入位置");
  }
  if (!mainContent.includes(ROUTE_HOOK_TARGET)) {
    throw new Error("不兼容的 Kimi Code 版本：未找到后端路由注入位置");
  }

  mainContent = removeBackendRoute(mainContent).replace(CSP_REPLACE_TARGET, CSP_SEARCH_PATTERN);
  const serverConfig = JSON.stringify({
    endpoint: endpoint.href,
    apiKey: modelInfo.apiKey,
    model: modelInfo.actualModel || modelInfo.model,
    systemPrompt: modelInfo.systemPrompt,
    temperature: typeof modelInfo.temperature === "number" ? modelInfo.temperature : 0.2,
    maxTokens: typeof modelInfo.maxTokens === "number" ? modelInfo.maxTokens : 1024,
  });
  const routeCode = BACKEND_ROUTE_CODE.replace("__SERVER_CONFIG_PLACEHOLDER__", () => serverConfig);
  const patchedMain = mainContent.replace(ROUTE_HOOK_TARGET, () => `${ROUTE_HOOK_TARGET}\n${routeCode}`);

  // 1. 生成并写入 Web 脚本
  const templatePath = path.join(__dirname, "template", "kimi-renamer.js");
  const finalScriptContent = fs.readFileSync(templatePath, "utf8");
  if (!fs.existsSync(htmlBak) || (!htmlContent.includes(SCRIPT_INJECTION) && fs.readFileSync(htmlBak, "utf8") !== htmlContent)) {
    fs.writeFileSync(htmlBak, htmlContent, "utf8");
  }
  const originalMain = fs.readFileSync(mainMjs, "utf8");
  if (!fs.existsSync(mainBak) || (!originalMain.includes(BACKEND_ROUTE_MARKER) && fs.readFileSync(mainBak, "utf8") !== originalMain)) {
    fs.writeFileSync(mainBak, originalMain, "utf8");
  }
  fs.writeFileSync(renamerJs, finalScriptContent, "utf8");

  // 复制重命名图标到 Web 资源目录
  const iconSource = path.join(__dirname, "assets", "Kimi.ico");
  const iconTarget = path.join(distWebDir, "kimi-renamer.ico");
  if (fs.existsSync(iconSource)) {
    fs.copyFileSync(iconSource, iconTarget);
  }

  // 2. 修改 Web 入口 HTML
  if (!htmlContent.includes(SCRIPT_INJECTION)) {
    const eol = htmlContent.includes("\r\n") ? "\r\n" : "\n";
    if (htmlContent.includes('<script src="/boot.js"></script>')) {
      htmlContent = htmlContent.replace(
        '<script src="/boot.js"></script>',
        `<script src="/boot.js"></script>${eol}    ${SCRIPT_INJECTION}`
      );
    } else {
      htmlContent = htmlContent.replace("</head>", `  ${SCRIPT_INJECTION}${eol}  </head>`);
    }
    fs.writeFileSync(indexHtml, htmlContent, "utf8");
  }

  // 3. 修改 dist/main.mjs (保留 CSP 并注入固定目标代理路由)
  fs.writeFileSync(mainMjs, patchedMain, "utf8");

  return { success: true, targetDir: kimiDir, modelInfo };
}

function removeScriptInjection(content) {
  const injectedLine = /^[ \t]*<script src="\/kimi-renamer\.js"><\/script>[ \t]*\r?\n/m;
  return injectedLine.test(content)
    ? content.replace(injectedLine, "")
    : content.replace(SCRIPT_INJECTION, "");
}

/**
 * 还原 npm 模式官方原版
 */
function restorePatch(kimiDir) {
  const distWebDir = getWebAssetsDir(kimiDir);
  if (!distWebDir) throw new Error("目标目录缺少 web-dist/index.html 或 dist-web/index.html");
  const distDir = path.join(kimiDir, "dist");
  const indexHtml = path.join(distWebDir, "index.html");
  const mainMjs = path.join(distDir, "main.mjs");
  const renamerJs = path.join(distWebDir, "kimi-renamer.js");
  const renamerIco = path.join(distWebDir, "kimi-renamer.ico");
  const htmlBak = path.join(distWebDir, "index.html.renamer.bak");
  const mainBak = path.join(distDir, "main.mjs.renamer.bak");

  let restoredAny = false;

  if (!fs.existsSync(mainBak) && fs.existsSync(mainMjs)) {
    removeBackendRoute(fs.readFileSync(mainMjs, "utf8"));
  }

  // 1. 还原 index.html
  if (fs.existsSync(htmlBak)) {
    fs.copyFileSync(htmlBak, indexHtml);
    fs.unlinkSync(htmlBak);
    restoredAny = true;
  } else if (fs.existsSync(indexHtml)) {
    const content = fs.readFileSync(indexHtml, "utf8");
    const stripped = removeScriptInjection(content);
    if (stripped !== content) {
      fs.writeFileSync(indexHtml, stripped, "utf8");
      restoredAny = true;
    }
  }

  // 2. 还原 main.mjs
  if (fs.existsSync(mainBak)) {
    fs.copyFileSync(mainBak, mainMjs);
    fs.unlinkSync(mainBak);
    restoredAny = true;
  } else if (fs.existsSync(mainMjs)) {
    let content = fs.readFileSync(mainMjs, "utf8");
    if (content.includes(CSP_REPLACE_TARGET)) {
      content = content.replace(CSP_REPLACE_TARGET, CSP_SEARCH_PATTERN);
      restoredAny = true;
    }
    if (content.includes(BACKEND_ROUTE_MARKER)) {
      content = removeBackendRoute(content);
      restoredAny = true;
    }
    fs.writeFileSync(mainMjs, content, "utf8");
  }

  // 3. 删除注入的静态资源
  if (fs.existsSync(renamerJs)) {
    fs.unlinkSync(renamerJs);
    restoredAny = true;
  }
  if (fs.existsSync(renamerIco)) {
    fs.unlinkSync(renamerIco);
    restoredAny = true;
  }

  return restoredAny;
}

module.exports = {
  SCRIPT_INJECTION,
  BACKEND_ROUTE_MARKER,
  BACKEND_ROUTE_END,
  isValidKimiDir,
  getWebAssetsDir,
  findKimiCodePath,
  checkStatus,
  applyPatch,
  restorePatch,
};
