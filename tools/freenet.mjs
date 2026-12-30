// Publish the game on Freenet: npm run freenet:publish (first time) / npm run freenet:update.
// Optional argument: the name of the fdev signing key (npm run freenet:update -- my-key).
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const [cmd, key = 'distant-worlds'] = process.argv.slice(2);
const cwd = fileURLToPath(new URL('..', import.meta.url));
const run = (c) => { console.log(`\n> ${c}`); execSync(c, { cwd, stdio: 'inherit' }); };
const read = (c) => execSync(c, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const stop = (m) => { console.error(`\n${m}`); process.exit(1); };

if (!['publish', 'update'].includes(cmd)) stop('Usage: node tools/freenet.mjs publish|update [key name]');
if (!/^[\w-]+$/.test(key)) stop('The key name can only have letters, digits, - and _.'); // it goes into a shell command

let keys;
try { keys = read('fdev website list'); }
catch (e) { stop(`fdev does not work here. Install it with: cargo install fdev\n${e.stderr}`); }
const hasKey = keys.split(/\r?\n/).some((l) => l.split(/\s+/)[0] === key);
// The site's address comes from the key: without it an update would land on another site.
if (cmd === 'update' && !hasKey) stop(`No key "${key}" on this computer. Restore your backup of it (or run freenet:publish for a new site).\n${keys}`);

// Never rebuild the contracts here: the galaxy's address is a hash of the wasm, so a new one is an empty galaxy.
for (const [dir, wasm] of [['contract', 'galaxy'], ['chat', 'chat']]) {
  let newer = '';
  try { newer = read(`git log --oneline ${read(`git log -1 --format=%H -- freenet/${wasm}.wasm`).trim()}..HEAD -- ${dir}/src`); }
  catch { /* not a git checkout: nothing to compare */ }
  if (newer) console.warn(`\nWARNING: ${dir}/src changed after freenet/${wasm}.wasm was built, so Freenet keeps the older rules:\n${newer}`
    + 'Rebuilding it (see README) gives the contract a new address, which starts empty.');
}

try {
  run('npm ci'); // not install: it can rewrite package-lock.json and get in the way of the next git pull
  run('npm test');
  run('npm run build');
  if (!hasKey) run(`fdev website init ${key}`);
  run(`fdev website ${cmd} dist --key ${key}`);
} catch (e) { stop(`Stopped, the publish did not complete: ${e.message}`); }
