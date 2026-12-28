const { app, BrowserWindow, ipcMain, screen } = require("electron");
const path = require("path");
const { spawn } = require("child_process");

let mainWindow = null;
let collector = null;
let windowWidth = 200;
let windowHeight = 80;
let baseWidth = 192;
let baseHeight = 66;
let isDragging = false;
let dragStart = null;

function getClampedPosition(win, x, y, width, height) {
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    width <= 0 ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return { x: 0, y: 0 };
  }
  const point = screen.getDisplayNearestPoint({ x, y });
  const area = point.workArea || point.bounds;
  if (
    !area ||
    !Number.isFinite(area.x) ||
    !Number.isFinite(area.y) ||
    !Number.isFinite(area.width) ||
    !Number.isFinite(area.height)
  ) {
    return { x: 0, y: 0 };
  }
  const maxX = area.x + area.width - width - 8;
  const maxY = area.y + area.height - height - 8;
  return {
    x: Math.max(area.x + 8, Math.min(x, Math.max(area.x + 8, maxX))),
    y: Math.max(area.y + 8, Math.min(y, Math.max(area.y + 8, maxY))),
  };
}

function placeWindow(win) {
  const point = screen.getCursorScreenPoint();
  const [width, height] = win.getSize();
  const pos = getClampedPosition(win, point.x, point.y, width, height);
  const safeWidth = Number.isFinite(width) && width > 0 ? width : windowWidth;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : windowHeight;
  const safeX = Number.isFinite(pos.x) ? pos.x : 0;
  const safeY = Number.isFinite(pos.y) ? pos.y : 0;
  win.setBounds({ x: Math.round(safeX), y: Math.round(safeY), width: safeWidth, height: safeHeight });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 200,
    height: 80,
    show: false,
    frame: false,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  mainWindow.on("resize", () => console.log("window-resize", mainWindow.getSize()));
  mainWindow.once("ready-to-show", () => {
    placeWindow(mainWindow);
    mainWindow.setAlwaysOnTop(true, "screen-saver");
    mainWindow.show();
    console.log("floating window", mainWindow.getBounds());
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function parseState(line) {
  if (line.includes("완료:")) return { state: "done", source: line.trim() };
  if (line.includes("확인 대기")) return { state: "needsAction", source: line.trim() };
  if (line.includes("작업 중:")) return { state: "running", source: line.trim() };
  if (line.includes("대기:")) return { state: "idle", source: line.trim() };
  if (line.includes("오류:")) return { state: "error", source: line.trim() };
  return null;
}

function startCollector() {
  const collectorPath = path.join(__dirname, "..", "01-state", "collector.js");

  collector = spawn(process.execPath, [collectorPath], {
    cwd: path.join(__dirname, ".."),
    stdio: ["ignore", "pipe", "pipe"],
  });

  collector.stdout.on("data", (chunk) => {
    const text = chunk.toString();
    for (const line of text.split(/\r?\n/)) {
      const state = parseState(line);
      if (state && mainWindow) {
        mainWindow.webContents.send("state", state);
      }
    }
  });

  collector.stderr.on("data", (chunk) => {
    if (mainWindow) mainWindow.webContents.send("log", chunk.toString().trim());
  });

  collector.on("exit", (code) => {
    if (mainWindow) mainWindow.webContents.send("log", `수집기 종료: ${code}`);
  });
}

ipcMain.on("quit", () => app.quit());
ipcMain.on("drag-start", (_event, startClientX, startClientY, startLeft, startTop) => {
  dragStart = { startClientX, startClientY, startLeft, startTop };
  const b = mainWindow.getBounds();
  mainWindow.setBounds({ x: Math.round(b.x), y: Math.round(b.y), width: baseWidth, height: baseHeight });
  isDragging = true;
  console.log("drag-start", baseWidth, baseHeight);
});
ipcMain.on("drag-end", () => {
  isDragging = false;
  console.log("drag-end");
});
ipcMain.on("resize-window", (_event, width, height) => {
  console.log("resize-window", width, height, "dragging", isDragging);
  if (!mainWindow || isDragging) return;
  windowWidth = width;
  windowHeight = height;
  mainWindow.setContentSize(width, height);
});
ipcMain.on("move-window", (_event, x, y) => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized() || mainWindow.isFullScreen()) {
    isDragging = false;
    dragStart = null;
    return;
  }
  const targetX = dragStart ? Math.round(dragStart.startLeft + (x - dragStart.startClientX)) : Math.round(x);
  const targetY = dragStart ? Math.round(dragStart.startTop + (y - dragStart.startClientY)) : Math.round(y);
  const pos = getClampedPosition(mainWindow, targetX, targetY, baseWidth, baseHeight);
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) {
    console.error("invalid move target", { x, y, width: baseWidth, height: baseHeight, pos });
    return;
  }
  const targetX = Math.round(pos.x);
  const targetY = Math.round(pos.y);
  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
    console.error("invalid move target rounded", { x: pos.x, y: pos.y, targetX, targetY });
    return;
  }
  try {
    mainWindow.setBounds({ x: targetX, y: targetY, width: baseWidth, height: baseHeight });
  } catch (error) {
    console.error("setBounds failed", { x: targetX, y: targetY, width: baseWidth, height: baseHeight, message: error && error.message });
  }
});

app.whenReady().then(() => {
  createWindow();
  startCollector();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  if (collector) collector.kill();
});
