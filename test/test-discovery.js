const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { isValidKimiDir, getWebAssetsDir, applyPatch, checkStatus, restorePatch } = require("../src/npm-patch");

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "kimi 路径测试-"));
const win = process.platform === "win32";
const originalHtml = '<head><script src="/boot.js"></script></head>\r\n';
const originalMain = 'registerConfigRoutes(apiV1, core);\n';
const model = { endpoint: "https://example.invalid/v1/chat/completions", apiKey: "test-key", actualModel: "test" };

function createPackage(dir, webName) {
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, webName), { recursive: true });
  fs.writeFileSync(path.join(dir, "dist", "main.mjs"), originalMain);
  fs.writeFileSync(path.join(dir, webName, "index.html"), originalHtml);
  return dir;
}

try {
  const prefix = path.join(sandbox, ".local", "node24");
  const bin = win ? prefix : path.join(prefix, "bin");
  const globalRoot = path.join(prefix, ...(win ? [] : ["lib"]), "node_modules");
  const active = createPackage(path.join(globalRoot, "@moonshot-ai", "kimi-code"), "web-dist");
  const legacy = createPackage(path.join(sandbox, "legacy"), "dist-web");
  const other = createPackage(path.join(sandbox, "other", "@moonshot-ai", "kimi-code"), "web-dist");
  const unrelated = path.join(sandbox, "first-bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(unrelated);
  const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, APPDATA: sandbox };
  for (const key of Object.keys(env)) {
    if (["path", "npm_config_prefix"].includes(key.toLowerCase())) delete env[key];
  }
  env.PATH = [unrelated, bin].join(path.delimiter);
  const npmRoot = path.dirname(path.dirname(other));
  const npmStub = path.join(bin, win ? "npm.cmd" : "npm");
  fs.writeFileSync(path.join(bin, "npm-root.js"), `process.stdout.write(${JSON.stringify(npmRoot)});`);
  fs.writeFileSync(npmStub, win
    ? `@"${process.execPath}" "%~dp0npm-root.js"\r\n`
    : `#!/bin/sh\nprintf '%s\\n' '${npmRoot.replace(/'/g, "'\\''")}'\n`, { mode: 0o755 });
  if (win) {
    fs.writeFileSync(path.join(bin, "kimi.cmd"), "@exit /b 0\r\n");
    fs.writeFileSync(path.join(unrelated, "kimi.cmd"), "@exit /b 0\r\n");
  } else {
    fs.symlinkSync(path.join(active, "dist", "main.mjs"), path.join(bin, "kimi"));
    fs.chmodSync(path.join(active, "dist", "main.mjs"), 0o755);
    fs.writeFileSync(path.join(unrelated, "kimi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const source = `const p = require(${JSON.stringify(path.resolve(__dirname, "../src/patcher"))}); process.stdout.write(p.findKimiCodePath() || "");`;
  const discover = () => execFileSync(process.execPath, ["-e", source], { env, encoding: "utf8" });
  assert.strictEqual(discover(), fs.realpathSync(active), "应匹配 PATH 中有效的 kimi，不受另一 npm 前缀影响");
  fs.unlinkSync(path.join(bin, win ? "kimi.cmd" : "kimi"));
  assert.strictEqual(discover(), fs.realpathSync(other), "无有效启动器时应回退到 npm root -g");
  fs.unlinkSync(npmStub);
  env.NPM_CONFIG_PREFIX = prefix;
  assert.strictEqual(discover(), fs.realpathSync(active), "npm 不可用时应识别自定义前缀");

  for (const dir of [active, legacy]) {
    const web = getWebAssetsDir(dir);
    assert.ok(isValidKimiDir(dir));
    applyPatch(dir, model);
    applyPatch(dir, model);
    assert.ok(checkStatus(dir).isFullyPatched);
    assert.ok(fs.readFileSync(path.join(web, "index.html"), "utf8").includes("/kimi-renamer.js"));
    assert.ok(fs.existsSync(path.join(web, "kimi-renamer.ico")));
    assert.ok(restorePatch(dir));
    assert.strictEqual(fs.readFileSync(path.join(web, "index.html"), "utf8"), originalHtml);
    assert.strictEqual(fs.readFileSync(path.join(dir, "dist", "main.mjs"), "utf8"), originalMain);
    assert.ok(!fs.existsSync(path.join(web, "kimi-renamer.js")));
    assert.ok(!checkStatus(dir).isFullyPatched);
  }

  fs.mkdirSync(path.join(active, "dist-web"));
  fs.writeFileSync(path.join(active, "dist-web", "index.html"), "stale assets");
  applyPatch(active, model);
  assert.strictEqual(getWebAssetsDir(active), path.join(active, "web-dist"));
  assert.strictEqual(fs.readFileSync(path.join(active, "dist-web", "index.html"), "utf8"), "stale assets");
  restorePatch(active);
  const invalid = path.join(sandbox, "invalid");
  fs.mkdirSync(path.join(invalid, "web-dist", "index.html"), { recursive: true });
  fs.mkdirSync(path.join(invalid, "dist"));
  fs.writeFileSync(path.join(invalid, "dist", "main.mjs"), "");
  assert.ok(!isValidKimiDir(invalid), "目录不能当作 index.html 文件");
  console.log("新旧 Web 布局、PATH 多版本、npm 回退及 patch/status/restore 测试通过");
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
