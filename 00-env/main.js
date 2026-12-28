const { app, BrowserWindow } = require("electron");

function createWindow() {
  const win = new BrowserWindow({ width: 800, height: 600 });
  win.loadFile("index.html");
  console.log("window created");
}

app.whenReady().then(() => {
  createWindow();
  setTimeout(() => app.quit(), 3000);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
