// Start the bot and the local WebApp together for Windows development.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const localConfigPath = path.join(root, 'config', 'webapp.json');
const exampleConfigPath = path.join(root, 'config', 'webapp.example.json');
const webappConfig = JSON.parse(fs.readFileSync(
    fs.existsSync(localConfigPath) ? localConfigPath : exampleConfigPath,
    'utf8',
));
const env = {
    ...process.env,
    // Keep the address in the project config so local start-up needs no
    // per-terminal environment-variable setup.
    WEBAPP_PUBLIC_URL: webappConfig.publicUrl || '',
};
const children = [
    spawn(process.execPath, ['bot/index.js'], { cwd: root, env, stdio: 'inherit' }),
    spawn(process.execPath, ['webapp/server.js'], { cwd: root, env, stdio: 'inherit' }),
];
let stopping = false;

function stop(code = 0) {
    if (stopping) return;
    stopping = true;
    for (const child of children) {
        if (child.exitCode === null && !child.killed) child.kill();
    }
    setTimeout(() => process.exit(code), 300);
}

for (const child of children) {
    child.on('error', (error) => {
        console.error('Could not start local service:', error.message);
        stop(1);
    });
    child.on('exit', (code) => {
        if (!stopping) stop(code || 0);
    });
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
