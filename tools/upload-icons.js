// One-off uploader: pushes assets/icons/*.png as Discord application emojis.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

const TOKEN = process.env.DISCORD_TOKEN;
const APP_ID = '1586342758413500511';
const DIR = path.join(__dirname, '..', 'assets', 'icons');
const API = 'https://discord.com/api/v10';

async function main() {
  const files = fs.readdirSync(DIR).filter(f => f.toLowerCase().endsWith('.png'));
  const existingRes = await fetch(`${API}/applications/${APP_ID}/emojis`, {
    headers: { Authorization: `Bot ${TOKEN}` }
  });
  const existing = (await existingRes.json()).items || [];
  const existingNames = new Set(existing.map(e => e.name));

  for (const file of files) {
    const name = path.basename(file, '.png');
    if (existingNames.has(name)) {
      console.log(`skip ${name} (already exists)`);
      continue;
    }
    const b64 = fs.readFileSync(path.join(DIR, file)).toString('base64');
    const res = await fetch(`${API}/applications/${APP_ID}/emojis`, {
      method: 'POST',
      headers: { Authorization: `Bot ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, image: `data:image/png;base64,${b64}` })
    });
    const data = await res.json();
    if (!res.ok) {
      console.error(`FAIL ${name}: ${res.status} ${JSON.stringify(data).slice(0, 300)}`);
      continue;
    }
    console.log(`uploaded ${name} -> id=${data.id} url=${data.image_url || ''}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
