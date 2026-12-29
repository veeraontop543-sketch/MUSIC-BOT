// Starts the bundled Lavalink node inside this container when the build step provided
// lavalink/Lavalink.jar and lavalink/runtime/bin/java (Linux/Render).
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'lavalink');
const JAR = path.join(DIR, 'Lavalink.jar');
const JAVA = path.join(DIR, 'runtime', 'bin', 'java');
const CONFIG_SRC = path.join(ROOT, 'config', 'lavalink.yml');
const CONFIG_DEST = path.join(DIR, 'application.yml');

function bundledLavalinkAvailable(root = ROOT) {
  return process.platform === 'linux'
    && fs.existsSync(JAR)
    && fs.existsSync(JAVA);
}

function startBundledLavalink({ env = process.env, log = console } = {}) {
  if (!bundledLavalinkAvailable()) return null;
  if (!env.LAVALINK_PASSWORD) {
    log.error('[lavalink-local] LAVALINK_PASSWORD is not set; cannot start bundled node.');
    return null;
  }
  fs.mkdirSync(DIR, { recursive: true });
  fs.copyFileSync(CONFIG_SRC, CONFIG_DEST);
  const child = spawn(JAVA, ['-Xms32M', '-Xmx192M', '-jar', 'Lavalink.jar'], {
    cwd: DIR,
    env: { ...env, JAVA_TOOL_OPTIONS: '' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    let buffer = '';
    stream.on('data', chunk => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) if (line.trim()) log.log(`[lavalink-jvm] ${line}`);
    });
  }
  child.on('error', err => log.error('[lavalink-local] Spawn failed:', err.message));
  child.on('exit', (code, signal) => {
    log.warn(`[lavalink-local] Node exited (code=${code} signal=${signal}).`);
  });
  const kill = () => {
    try { child.kill('SIGTERM'); } catch {}
  };
  process.once('exit', kill);
  env.LOCAL_LAVALINK = '1';
  env.LAVALINK_HOST = '127.0.0.1';
  env.LAVALINK_PORT = '2333';
  env.LAVALINK_SECURE = 'false';
  log.log('[lavalink-local] Starting bundled Lavalink on 127.0.0.1:2333.');
  return child;
}

module.exports = { bundledLavalinkAvailable, startBundledLavalink };
