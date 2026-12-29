// Downloads a portable JRE and Lavalink.jar into lavalink/ (gitignored) on Linux hosts.
// Render's free bot service has YouTube-friendly egress, so the Lavalink node runs inside
// the same container instead of a separate Render service that YouTube tarpits.
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'lavalink');
const JAR = path.join(DIR, 'Lavalink.jar');
const RUNTIME = path.join(DIR, 'runtime');
const JAVA = path.join(RUNTIME, 'bin', 'java');

const JRE_URL = 'https://api.adoptium.net/v3/binary/latest/21/ga/linux/x64/jre/hotspot/normal/eclipse';
const JAR_URL = 'https://github.com/lavalink-devs/Lavalink/releases/download/4.3.0/Lavalink.jar';

async function download(url, dest) {
  console.log(`[setup-lavalink] downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`Download failed: ${res.status} ${url}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
  console.log(`[setup-lavalink] saved ${dest} (${Math.round(fs.statSync(dest).size / 1048576)} MB)`);
}

async function main() {
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    console.log('[setup-lavalink] skipped (Linux x64 only).');
    return;
  }
  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(JAR)) await download(JAR_URL, JAR);
  if (!fs.existsSync(JAVA)) {
    const archive = path.join(DIR, 'jre.tar.gz');
    const extractDir = path.join(DIR, 'jre-extract');
    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.mkdirSync(extractDir, { recursive: true });
    await download(JRE_URL, archive);
    execFileSync('tar', ['-xzf', archive, '-C', extractDir], { stdio: 'inherit' });
    fs.rmSync(archive, { force: true });
    const top = fs.readdirSync(extractDir).map(name => path.join(extractDir, name))[0];
    if (!top) throw new Error('JRE archive was empty');
    fs.rmSync(RUNTIME, { recursive: true, force: true });
    fs.renameSync(top, RUNTIME);
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  if (!fs.existsSync(JAVA)) throw new Error('Java runtime missing after extraction');
  fs.chmodSync(JAVA, 0o755);
  console.log('[setup-lavalink] ready:', JAVA);
}

main().catch(err => {
  console.error('[setup-lavalink] failed:', err);
  process.exit(1);
});
