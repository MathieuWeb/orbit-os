const { app, BrowserWindow, ipcMain, Menu, shell, dialog, clipboard, nativeImage } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const pty = require('node-pty');
const createStore = require('./services/store');
const projects = require('./services/projects');
const usage = require('./services/usage');
const finder = require('./services/modelFinder');
const system = require('./services/system');
const constellation = require('./services/constellation');
const dictation = require('./services/dictation');

// Renamed from "AI Terminal": keep the existing settings, tabs and favorites folder.
app.setPath('userData', path.join(app.getPath('appData'), 'AI Terminal'));

const SHELL = process.env.SHELL || '/bin/zsh';
const MODEL_RE = /^[\w.\-/:]+$/; // Ollama tags: letters, digits, . - _ / :

// Add a preset here: key -> label, binary to check, and the command to run (null = plain shell).
const PRESETS = {
  claude: { label: 'Claude Code', bin: 'claude', cmd: () => `claude --settings ${shq(claudeStatusSettings())}` },
  codex: { label: 'Codex', bin: 'codex', cmd: () => 'codex' },
  // Key stays 'gemini' (saved tabs/settings); Google replaced Gemini CLI with Antigravity CLI (agy) in June 2026.
  gemini: { label: 'Antigravity', bin: 'gemini', cmd: () => 'agy' },
  // OpenCode runs the local Ollama model as an agent (config: ~/.config/opencode/opencode.json).
  opencode: { label: 'OpenCode', bin: 'opencode', cmd: () => 'opencode' },
  ollama: { label: 'Local model', bin: 'ollama', cmd: (o) => `ollama run ${o.model} --hidethinking` },
  shell: { label: 'Plain terminal', bin: null, cmd: () => null },
};

let win, store, stopWatch;
const ptys = new Map();
let nextId = 1;

const send = (ch, ...a) => win && !win.isDestroyed() && win.webContents.send(ch, ...a);

function parseEnv(text) {
  const env = {};
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

// Drop session vars inherited when the app itself was started from a Claude Code terminal;
// the login shell re-adds anything the user sets in their own profile.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CLAUDE_PID|CLAUDE_EFFORT)/.test(k)));

function baseEnv(preset) {
  return {
    ...inherited,
    LANG: process.env.LANG || 'en_US.UTF-8',
    ...parseEnv(store.get('settings').env[preset]),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    TERM_PROGRAM: 'AI-Terminal',
  };
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const statusFile = () => path.join(app.getPath('userData'), 'claude-status.json');
const eventsFile = () => path.join(app.getPath('userData'), 'agent-events.log');

// Live Claude limits: app-launched sessions get a status line script that saves the status JSON
// (it carries `rate_limits`), then runs the user's own status line so theirs still shows.
function claudeStatusSettings() {
  const dir = app.getPath('userData');
  let own = '';
  try { own = JSON.parse(fs.readFileSync(path.join(require('os').homedir(), '.claude', 'settings.json'), 'utf8')).statusLine?.command || ''; } catch {}
  const f = statusFile(), script = path.join(dir, 'claude-status.sh'), settings = path.join(dir, 'claude-settings.json');
  fs.writeFileSync(script, `#!/bin/sh\nf=${shq(f)}\ncat > "$f.tmp" && mv "$f.tmp" "$f"\n${own ? `sh -c ${shq(own)} < "$f"\n` : ''}`);
  // Exact tab state: Claude's hooks append "<tab id> <event>" lines that watchEvents() forwards to the UI.
  const hook = (ev, matcher) => [{ ...(matcher && { matcher }), hooks: [{ type: 'command', command: `printf '%s ${ev}\\n' "$ORBIT_TAB" >> ${shq(eventsFile())}` }] }];
  const hooks = { UserPromptSubmit: hook('busy'), PostToolUse: hook('busy'), Stop: hook('done'), Notification: hook('ask', 'permission_prompt|elicitation_dialog') };
  fs.writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: `sh ${shq(script)}` }, hooks }));
  return settings;
}

function catalogFile() { return path.join(app.getPath('userData'), 'models.json'); }
function loadCatalog() {
  for (const f of [catalogFile(), path.join(__dirname, 'models.json')]) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  }
  return { models: [] };
}

// ---------- terminals ----------
ipcMain.handle('pty:spawn', (_e, { preset, cwd, cols, rows, model, pull }) => {
  const p = PRESETS[preset];
  if (!p) throw new Error('Unknown preset');
  const dir = cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? cwd : require('os').homedir();
  let cmd;
  if (pull) {
    if (!MODEL_RE.test(pull)) throw new Error('Bad model tag');
    // Invisible OSC marker tells us the pull succeeded so we can set it as default.
    cmd = `ollama pull ${pull} && printf '\\033]7777;pull-ok\\007'`;
  } else {
    const m = model || store.get('settings').defaultModel;
    if (preset === 'ollama' && !MODEL_RE.test(m || '')) throw new Error('No local model chosen yet');
    cmd = p.cmd({ model: m });
  }
  // After the AI exits you land in a normal login shell, like Terminal.app.
  const args = cmd ? ['-l', '-i', '-c', `${cmd}; exec ${SHELL} -l`] : ['-l'];
  const id = nextId++;
  const proc = pty.spawn(SHELL, args, { name: 'xterm-256color', cols: cols || 100, rows: rows || 30, cwd: dir, env: { ...baseEnv(preset), ORBIT_TAB: String(id) } });
  ptys.set(id, proc);
  proc.onData((d) => {
    if (pull && d.includes('\x1b]7777;pull-ok\x07')) {
      store.set('settings', { ...store.get('settings'), defaultModel: pull });
      send('model:default', pull);
    }
    send('pty:data', id, d);
  });
  proc.onExit(({ exitCode }) => { ptys.delete(id); send('pty:exit', id, exitCode); });
  return { id, cwd: dir };
});
ipcMain.on('pty:write', (_e, id, data) => ptys.get(id)?.write(data));
ipcMain.on('pty:resize', (_e, id, cols, rows) => { try { ptys.get(id)?.resize(Math.max(2, cols), Math.max(2, rows)); } catch {} });
ipcMain.on('pty:kill', (_e, id) => { try { ptys.get(id)?.kill(); } catch {} ptys.delete(id); });

ipcMain.handle('prompt:files', async () => {
  const result = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'] });
  return result.canceled ? [] : result.filePaths;
});
ipcMain.handle('dictation:start', (_e, locale) => dictation.start(
  app.isPackaged ? path.join(process.resourcesPath, 'orbit-dictation') : path.join(__dirname, 'build/orbit-dictation'),
  locale, (event) => send('dictation:event', event)));
ipcMain.handle('dictation:stop', () => dictation.stop());

// ---------- state ----------
ipcMain.handle('state:get', () => ({
  settings: store.get('settings'), tabs: store.get('tabs'), lastAi: store.get('lastAi'), favorites: store.get('favorites'),
  presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { label: v.label, bin: v.bin }])),
}));
ipcMain.handle('state:set', (_e, key, value) => {
  if (!['settings', 'tabs', 'lastAi', 'favorites'].includes(key)) return;
  const before = store.get('settings').projectsRoot;
  store.set(key, value);
  if (key === 'settings' && value.projectsRoot !== before) watchProjects();
});

// ---------- projects ----------
function watchProjects() {
  stopWatch && stopWatch();
  const root = store.get('settings').projectsRoot;
  stopWatch = projects.watch(root, (l) => send('projects:changed', l));
  send('projects:changed', projects.list(root));
}
ipcMain.handle('projects:list', () => projects.list(store.get('settings').projectsRoot));
ipcMain.handle('projects:create', () => {
  fs.mkdirSync(projects.expand(store.get('settings').projectsRoot), { recursive: true });
  watchProjects();
});
ipcMain.handle('projects:chooseRoot', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// ---------- tools, system, usage ----------
ipcMain.handle('tools:status', async () => {
  const [claude, codex, gemini, ollama, opencode] = await Promise.all(['claude', 'codex', 'agy', 'ollama', 'opencode'].map(system.which));
  return { installed: { claude: !!claude, codex: !!codex, gemini: !!gemini, ollama: !!ollama, opencode: !!opencode }, ollama: await system.ollama() };
});
ipcMain.handle('system:apps', () => system.apps());
ipcMain.handle('system:free', async (_e, { apps = [], models = [] }) => {
  // Only quit apps that are in our own current list; the renderer's names are not trusted as-is.
  const known = new Set((await system.apps()).map((a) => a.name));
  const quit = await Promise.all(apps.filter((n) => known.has(n)).map(system.quitApp));
  const loaded = new Set(((await system.ollama()).loaded || []).map((m) => m.name));
  await Promise.all(models.filter((m) => loaded.has(m)).map(system.unloadModel));
  return { quit: quit.filter(Boolean).length, asked: apps.length };
});
// Walks every project folder (~0.5 s): cached 60 s so reopening the view stays instant.
let cstCache = { at: 0, data: null };
ipcMain.handle('constellation:data', () => {
  if (Date.now() - cstCache.at > 60e3) cstCache = { at: Date.now(), data: constellation.collect(projects.expand(store.get('settings').projectsRoot)) };
  return cstCache.data;
});
ipcMain.handle('system:stats', async () => ({ ...(await system.memory()), cpu: system.cpu() }));
ipcMain.handle('usage:logs', async () => {
  const [claude, codex] = await Promise.all([usage.claudeStats(), usage.codexStats()]);
  return { claude, codex };
});
// The renderer polls every 15 s; vendor servers are asked at most every 45 s.
const apiCache = { at: 0, claude: null, codex: null };
ipcMain.handle('usage:live', async () => {
  if (Date.now() - apiCache.at > 45e3) {
    apiCache.at = Date.now();
    [apiCache.claude, apiCache.codex] = await Promise.all([usage.claudeApi(), usage.codexApi()]);
  }
  let claude = apiCache.claude;
  if (!claude) try {
    const f = statusFile(), items = usage.claudeLive(JSON.parse(fs.readFileSync(f, 'utf8')));
    if (items.length) claude = { items, at: fs.statSync(f).mtimeMs };
  } catch {}
  const codex = apiCache.codex || usage.codexLive();
  return { claude: claude && { ok: true, live: true, ...claude }, codex: codex && { ok: true, live: true, ...codex } };
});
const capturing = {};
ipcMain.handle('usage:capture', async (_e, tool) => {
  const cfg = { claude: { cmd: 'claude', slash: '/usage' }, codex: { cmd: 'codex', slash: '/status' }, gemini: { cmd: 'agy', slash: '/usage' } }[tool];
  if (!cfg) return null;
  if (!(await system.which(cfg.cmd))) return { ok: false, error: 'not installed', at: Date.now() };
  // One capture per tool at a time; a second click reuses the running one.
  capturing[tool] ||= usage.captureCli({ ...cfg, cwd: path.join(app.getPath('userData'), 'usage-probe'), env: baseEnv(tool) })
    .catch((e) => ({ ok: false, error: e.message, text: '' }))
    .finally(() => { capturing[tool] = null; });
  const r = await capturing[tool];
  if (r.ok && /How would you like to authenticate|Sign in with Google/i.test(r.text || '')) return { ...r, ok: false, error: 'Not signed in yet. Open it once in a tab and log in.', items: [], at: Date.now() };
  return { ...r, items: r.ok ? usage.parseUsage(r.text || '') : [], at: Date.now() };
});

// ---------- model finder ----------
ipcMain.handle('finder:run', () => {
  const hw = finder.detectHardware();
  const catalog = loadCatalog();
  return { hw, ...finder.pick(catalog.models, hw.usableGB), note: catalog.note, refreshed: catalog.refreshed || null };
});
ipcMain.handle('finder:refresh', async () => {
  const catalog = loadCatalog();
  const models = await finder.refreshCatalog(catalog.models);
  fs.writeFileSync(catalogFile(), JSON.stringify({ ...catalog, models, refreshed: new Date().toISOString() }, null, 2));
  return { checked: models.length, missing: models.filter((m) => !m.verified).map((m) => m.tag) };
});
ipcMain.handle('open:url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); }); // http too, for localhost dev servers
ipcMain.handle('usage:tabs', async (_e, list) => Object.fromEntries(await Promise.all(list.slice(0, 50)
  .filter((t) => ['claude', 'codex'].includes(t.tool) && typeof t.cwd === 'string')
  .map(async (t) => [t.uid, await usage.tabTokens(t.tool, t.cwd, Number(t.since) || Date.now())]))));

// ---------- file paths printed in terminals ----------
const absPath = (cwd, p) => path.resolve(String(cwd || os.homedir()), String(p).replace(/^~(?=\/|$)/, os.homedir()));
ipcMain.handle('paths:exist', (_e, cwd, list) => list.slice(0, 50).filter((p) => { try { return fs.statSync(absPath(cwd, p)).isFile(); } catch { return false; } }));
let editorBin = null;
// Terminal text is untrusted: open it in an editor or reveal in Finder, never run it.
ipcMain.handle('open:file', async (_e, cwd, p, line, col) => {
  const file = absPath(cwd, p);
  if (!fs.existsSync(file)) return;
  editorBin ??= (await system.which('code')) || (await system.which('cursor')) || ''; // full path: Finder-launched apps lack the shell PATH
  const editor = editorBin;
  if (editor) require('child_process').execFile(editor, ['-g', `${file}:${Number(line) || 1}:${Number(col) || 1}`], () => {});
  else shell.showItemInFolder(file);
});
// ---------- agent events from hooks ----------
function watchEvents() {
  const f = eventsFile();
  fs.writeFileSync(f, ''); // tab ids restart at 1 each launch
  let pos = 0;
  // shortcut: rereads the whole file per change; it's emptied each launch, so it stays small.
  fs.watch(f, () => {
    const buf = fs.readFileSync(f), text = buf.subarray(pos).toString();
    if (!text.endsWith('\n')) return; // wait for the rest of a half-written line
    pos = buf.length;
    for (const line of text.split('\n')) {
      const [id, ev] = line.split(' ');
      if (ptys.has(Number(id)) && /^(busy|done|ask)$/.test(ev)) send('agent:event', Number(id), ev);
    }
  });
}
ipcMain.on('win:focus', () => { if (win) { win.show(); win.focus(); } });

// ---------- clipboard images: keep the last 5 copied images as PNG files ----------
const CLIPS = 5;
let clipDir, lastClip = '';
const clipFiles = () => fs.readdirSync(clipDir).filter((f) => f.endsWith('.png'))
  .map((f) => path.join(clipDir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
const clipList = () => clipFiles().map((p) => ({ path: p, thumb: nativeImage.createFromPath(p).resize({ height: 120 }).toDataURL() }));
// shortcut: polls every 1.5 s (Electron has no clipboard-change event), fine for one window.
async function pollClipboard() {
  if (!(await clipboard.has('image/png'))) return; // Electron 45+: async W3C-style clipboard API
  const item = (await clipboard.read()).find((i) => i.types.includes('image/png'));
  if (!item) return;
  const png = Buffer.from(await (await item.getType('image/png')).arrayBuffer()), hash = crypto.createHash('sha1').update(png).digest('hex').slice(0, 16);
  if (hash === lastClip) return;
  lastClip = hash;
  const file = path.join(clipDir, hash + '.png');
  if (fs.existsSync(file)) { const now = new Date(); fs.utimesSync(file, now, now); } // copied again: move to front
  else fs.writeFileSync(file, png);
  clipFiles().slice(CLIPS).forEach((p) => fs.rmSync(p, { force: true }));
  win?.webContents.send('clips:changed', clipList());
}
ipcMain.handle('clips:list', () => clipList());

// ---------- window ----------
function createWindow() {
  const b = store.get('window');
  win = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y, minWidth: 960, minHeight: 600,
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: '#05070d', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('render-process-gone', () => dictation.cancel());
  win.webContents.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) dictation.cancel(); });
  win.once('ready-to-show', () => win.show());
  win.on('close', () => store.set('window', win.getBounds()));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// No Cmd+W "close window" here: the renderer uses Cmd+W to close a tab.
Menu.setApplicationMenu(Menu.buildFromTemplate([
  { label: 'Orbit OS', submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] },
  { label: 'Edit', submenu: [{ role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { role: 'togglefullscreen' }] },
  { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'zoom' }] },
]));

app.whenReady().then(() => {
  store = createStore(app.getPath('userData'));
  createWindow();
  clipDir = path.join(app.getPath('userData'), 'clips');
  fs.mkdirSync(clipDir, { recursive: true });
  let polling = false;
  setInterval(() => { if (polling) return; polling = true; pollClipboard().catch(() => {}).finally(() => (polling = false)); }, 1500);
  win.webContents.once('did-finish-load', watchProjects);
  watchEvents();
  // Dev only: AIT_SHOT=/path.png [AIT_EVAL="js"] npm start -> runs the JS, saves a screenshot, quits.
  if (process.env.AIT_SHOT) win.webContents.on('console-message', (e) => console.log('[renderer]', e.message || e));
  if (process.env.AIT_SHOT) win.webContents.once('did-finish-load', async () => {
    await new Promise((r) => setTimeout(r, 3000));
    if (process.env.AIT_EVAL) { await win.webContents.executeJavaScript(process.env.AIT_EVAL).catch((e) => console.error(e)); await new Promise((r) => setTimeout(r, Number(process.env.AIT_WAIT || 2500))); }
    fs.writeFileSync(process.env.AIT_SHOT, (await win.webContents.capturePage()).toPNG());
    app.quit();
  });
});
app.on('before-quit', () => { dictation.cancel(); for (const p of ptys.values()) { try { p.kill(); } catch {} } store && store.flush(); });
app.on('window-all-closed', () => app.quit());
