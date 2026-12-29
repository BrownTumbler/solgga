const { app, BrowserWindow, screen, globalShortcut, ipcMain, Menu } = require('electron');
const path = require('node:path');
const { getStatus } = require('./status');

const GENERAL_ALERT_MS = 8000;
const ADHD_ALERT_MS = 4000;
const MODE_ALERT_MS = { general: GENERAL_ALERT_MS, focus: GENERAL_ALERT_MS, adhd: ADHD_ALERT_MS };
const POLL_MS = 1000;
const MANUAL_MS = 30000;
const DB_PATH = process.env.SOLARWORKS_DB || 'C:\\Users\\L23\\AppData\\Roaming\\Solar Work\\solar.db';
const STATES = ['대기', '진행중', '완료', '질문', '오류'];

const STATE_TO_RENDER = {
  '대기': 'idle',
  '진행중': 'running',
  '완료': 'done',
  '질문': 'question',
  '오류': 'error'
};
const ALERT_STATES = new Set(['완료', '질문', '오류']);

let currentState = '대기';
let currentAlert = false;
let currentDemo = false;
let currentMode = 'general';
let lastAlertKey = null;
let manualUntil = 0;
let alertTimer = null;
let pollTimer = null;
let iconWin = null;
let borderWins = new Map();
let controlWin = null;

function log(event, data = {}) {
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...data }));
}

function renderState(state) {
  return STATE_TO_RENDER[state] || 'idle';
}

function sendToBorder(win, code) {
  win.webContents.executeJavaScript(code).catch((error) => log('border-script-error', { error: String(error) }));
}

function getState() {
  return { demoMode: currentDemo, mode: currentMode, state: currentState, alert: currentAlert };
}

function sendState() {
  if (controlWin && !controlWin.isDestroyed()) {
    controlWin.webContents.send('demo:state-update', getState());
  }
}

function setBordersVisible(visible) {
  log('borders-visibility', { visible, count: borderWins.size });
  for (const [id, win] of borderWins) {
    if (win.isDestroyed()) continue;
    if (visible) {
      if (!win.isVisible()) win.show();
    } else {
      win.hide();
    }
  }
}

function clearAlert() {
  if (alertTimer) {
    clearTimeout(alertTimer);
    alertTimer = null;
  }
  for (const [id, win] of borderWins) {
    if (win.isDestroyed()) continue;
    sendToBorder(win, 'window.setSpikeAlert(null)');
  }
  setBordersVisible(false);
}

async function setState(state, alert, demo = false) {
  currentState = state;
  currentAlert = Boolean(alert);
  currentDemo = Boolean(demo);
  const render = renderState(state);

  if (iconWin && !iconWin.isDestroyed()) {
    iconWin.webContents.executeJavaScript(`window.setSpikeState(${JSON.stringify(render)})`).catch(() => {});
    iconWin.webContents.executeJavaScript(`window.setSpikeDemo(${demo ? 'true' : 'false'})`).catch(() => {});
  }

  if (currentAlert) {
    setBordersVisible(true);
    for (const [id, win] of borderWins) {
      if (win.isDestroyed()) continue;
      sendToBorder(win, `window.setSpikeState(${JSON.stringify(render)})`);
      sendToBorder(win, `window.setSpikeMode(${JSON.stringify(currentMode)})`);
      sendToBorder(win, `window.setSpikeAlert(${JSON.stringify(render)})`);
    }
    const alertMs = MODE_ALERT_MS[currentMode] || GENERAL_ALERT_MS;
    if (alertTimer) clearTimeout(alertTimer);
    alertTimer = setTimeout(() => {
      alertTimer = null;
      for (const [id, win] of borderWins) {
        if (win.isDestroyed()) continue;
        sendToBorder(win, 'window.setSpikeAlert(null)');
      }
      if (currentDemo && currentState === '완료') {
        setState('대기', false, true);
      }
    }, alertMs);
  } else {
    clearAlert();
  }

  log('state', { state, alert: currentAlert, demo: currentDemo, borders: borderWins.size });
  sendState();
}

async function poll() {
  log('poll-start');
  if (currentDemo) {
    pollTimer = null;
    return;
  }
  if (Date.now() < manualUntil) {
    pollTimer = setTimeout(poll, 1000);
    return;
  }

  try {
    const result = getStatus(DB_PATH);
    if (result.state !== currentState || result.alertKey !== lastAlertKey) {
      await setState(result.state, Boolean(result.alertKey), false);
      lastAlertKey = result.alertKey;
    }
  } catch (error) {
    if (currentState !== '오류' || lastAlertKey !== 'db-error') {
      await setState('오류', true, false);
      lastAlertKey = 'db-error';
    }
  }

  pollTimer = setTimeout(poll, POLL_MS);
}

function createIcon() {
  const primary = screen.getPrimaryDisplay();
  const work = primary.workArea;
  iconWin = new BrowserWindow({
    width: 168,
    height: 52,
    x: work.x + work.width - 168 - 24,
    y: work.y + work.height - 52 - 24,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  iconWin.setAlwaysOnTop(true, 'screen-saver');
  iconWin.loadFile(path.join(__dirname, 'index.html'), { query: { mode: 'icon' } });
  iconWin.once('ready-to-show', () => {
    iconWin.show();
    log('icon-created', { bounds: iconWin.getBounds(), displayId: primary.id });
  });
  iconWin.on('closed', () => { iconWin = null; });
  iconWin.on('context-menu', (event) => {
    log('icon-context-menu', { x: event.x, y: event.y });
    const menu = Menu.buildFromTemplate([
      { label: '종료', click: () => { log('icon-exit'); app.quit(); } }
    ]);
    menu.popup(iconWin, event.x, event.y);
  });
}

function createBorders() {
  const displays = [screen.getPrimaryDisplay()];
  for (const display of displays) {
    if (borderWins.has(display.id)) continue;
    const win = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: false,
      hasShadow: false,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false }
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true, { forward: true });
    win.loadFile(path.join(__dirname, 'index.html'), { query: { mode: 'border' } });
    win.once('ready-to-show', () => {
      if (currentAlert) {
        win.webContents.executeJavaScript(`window.setSpikeMode(${JSON.stringify(currentMode)})`).catch(() => {});
        win.show();
        win.webContents.executeJavaScript(`window.setSpikeAlert(${JSON.stringify(renderState(currentState))})`).catch(() => {});
      } else {
        win.hide();
      }
      log('border-created', { displayId: display.id, bounds: display.bounds, size: win.getSize(), visible: currentAlert });
    });
    borderWins.set(display.id, win);
  }
  log('displays', { count: displays.length, ids: displays.map((display) => display.id) });
}

function pruneBorders() {
  const ids = new Set(screen.getAllDisplays().map((display) => display.id));
  for (const [id, win] of borderWins) {
    if (!ids.has(id)) {
      win.destroy();
      borderWins.delete(id);
    }
  }
}

function setMode(mode) {
  if (!['general', 'focus', 'adhd'].includes(mode)) return;
  currentMode = mode;
  log('mode', { mode });
  refreshAll();
}

function refreshAll() {
  setState(currentState, currentAlert, currentDemo);
}

function createControlWindow() {
  if (controlWin && !controlWin.isDestroyed()) return controlWin;
  controlWin = new BrowserWindow({
    width: 380,
    height: 560,
    title: '솔까 테스트 제어',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  controlWin.loadFile(path.join(__dirname, 'control.html'));
  controlWin.once('ready-to-show', () => {
    controlWin.show();
    sendState();
  });
  controlWin.on('closed', () => {
    controlWin = null;
  });
  return controlWin;
}

function registerShortcuts() {
  const manualStates = ['대기', '진행중', '완료', '질문', '오류'];
  manualStates.forEach((state, index) => {
    globalShortcut.register(`Control+Alt+Shift+${index + 1}`, () => {
      if (currentDemo) {
        setState(state, ALERT_STATES.has(state), true);
      } else {
        manualUntil = Date.now() + MANUAL_MS;
        lastAlertKey = null;
        setState(state, ALERT_STATES.has(state), false);
      }
      log('manual-state', { state, index, demo: currentDemo });
    });
  });
  globalShortcut.register('Control+Alt+Shift+P', () => {
    if (controlWin && !controlWin.isDestroyed()) {
      controlWin.focus();
    } else {
      createControlWindow();
    }
  });
  globalShortcut.register('Control+Alt+Shift+Q', () => {
    log('quit');
    app.quit();
  });
}

ipcMain.on('icon:contextmenu', (event, x, y) => {
  log('icon-context-menu', { x, y });
  const menu = Menu.buildFromTemplate([
    { label: '일반', type: 'radio', checked: currentMode === 'general', click: () => setMode('general') },
    { label: '집중', type: 'radio', checked: currentMode === 'focus', click: () => setMode('focus') },
    { label: 'ADHD', type: 'radio', checked: currentMode === 'adhd', click: () => setMode('adhd') },
    { type: 'separator' },
    { label: '종료', click: () => { log('icon-exit'); app.quit(); } }
  ]);
  menu.popup(iconWin, x, y);
});

ipcMain.handle('demo:get', () => getState());

ipcMain.handle('demo:set-state', async (_event, state) => {
  if (!STATES.includes(state)) throw new Error('unknown state');
  if (!currentDemo) {
    currentDemo = true;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
  }
  await setState(state, ALERT_STATES.has(state), true);
  return getState();
});

ipcMain.handle('demo:enter', async () => {
  currentDemo = true;
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
  await setState('대기', false, true);
  return getState();
});



app.whenReady().then(() => {
  log('ready', { electron: process.versions.electron, db: DB_PATH, displays: screen.getAllDisplays().length });
  createIcon();
  createBorders();
  screen.on('display-added', () => { createBorders(); refreshAll(); });
  screen.on('display-removed', () => { pruneBorders(); refreshAll(); });
  screen.on('display-metrics-changed', () => { refreshAll(); });
  registerShortcuts();
  log('shortcuts-ready');
  setTimeout(() => {
    log('poll-first');
    poll();
  }, 1000);
});

app.on('window-all-closed', () => { log('window-all-closed'); });
app.on('before-quit', () => {
  if (pollTimer) clearTimeout(pollTimer);
  if (alertTimer) clearTimeout(alertTimer);
  globalShortcut.unregisterAll();
});