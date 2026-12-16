// Starts Electron with a clean environment. VS Code terminals set ELECTRON_RUN_AS_NODE,
// which makes Electron behave like plain Node and breaks the app window.
const { spawn } = require('child_process');
const path = require('path');
const electron = require('electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, [path.join(__dirname, '..')], { env, stdio: 'inherit', windowsHide: false });
child.on('exit', (code) => process.exit(code ?? 0));
