// Freenet game layer: viso sign-in, colonies (time on a planet, measured as proof of work), the
// leaderboard and progress kept in the node. index.html calls the returned hooks; it never imports
// this file unless a node serves the page.
import * as net from './net.js';
import { checkColony, checkHome, checkRaid, checkName, checkMessage, checkHere } from './check.js';
import { makeWorld, colonists, makeSpecies, ageOf } from '../world.js';
import { drawCreature } from '../draw.js';
import { colonyCost, canColonize, payColony, rushCost, RUSH, partsOf, homeSize, levelFor, titleFor, civTitle, defence, siegeCrew, BUILDINGS, siegeLoot, canSiege, payForSiege, besieged, SIEGE, withHome } from '../atlas.js';
import { textOk, CHAT_BITS, CHAT_LIVE, HERE_LIVE } from './chat.js';
import { grindAnte, anteBits } from './viso.js';
import { newMiner, mineSome, mineWith, minerScore, score, seconds, MAX_SCORE, HASHES_PER_SECOND, COLONY_BITS, colonyLimit, homeKey, validText, raidHash, raidScore, raidKey, today } from './colony.js';

// Viso avatars as object URLs, loaded once per persona; until then a coloured dot stands in.
const avatars = new Map();
function avatar(persona, onReady) {
  if (!avatars.has(persona)) {
    avatars.set(persona, null);
    net.loadPersona(persona).then((p) => { if (p?.avatar) { avatars.set(persona, URL.createObjectURL(new Blob([p.avatar]))); onReady(); } });
  }
  return avatars.get(persona);
}
// whole seconds first, so 239.6 s reads 3m 59s, never 3m 60s
const fmt = (s) => { if (!isFinite(s)) return '—'; const t = Math.floor(s); return t < 60 ? `${t}s` : t < 3600 ? `${Math.floor(t / 60)}m ${t % 60}s` : `${(t / 3600).toFixed(1)}h`; };
const hueOf = (persona) => parseInt(persona.slice(0, 4), 16) % 360;
const storeKey = (seed, persona) => `mine:${seed.replaceAll('_', '-')}:${persona.slice(0, 16)}`;

/** `app`: { world(), st(), setSt(s), toast(lines), esc(s), refresh() } from index.html. */
export async function start(app) {
  let galaxy = { colonies: {} }, me = null, nick = '', miner = null, minerSeed = null, lastPublish = 0;
  let profile = null; // my Viso persona: { name, avatar, ante, bits }
  const level = () => profile?.bits ?? 0, anteHex = () => (profile?.ante ? [...profile.ante].map((b) => b.toString(16).padStart(2, '0')).join('') : '');
  const q = new URLSearchParams(location.search);
  // dev only: a faster honest rate, to test colonies without waiting minutes
  const rate = q.has('node') && q.get('rate') ? Number(q.get('rate')) : HASHES_PER_SECOND;

  // Whatever another explorer published is checked here again, with the rules the contracts and the web server
  // apply (check.js), before it is shown or acted on: a server or a node that lies cannot make us see a flag, a
  // home, a name, a message or a raid that was not signed. A record is checked once (then remembered).
  const vetted = new WeakMap(), vettedKey = new Map(), RULES = { colony: checkColony, home: checkHome, raid: checkRaid, name: checkName, message: checkMessage, here: checkHere };
  function sound(kind, rec, seed) {
    if (!rec || typeof rec !== 'object') return false;
    if (vetted.has(rec)) return vetted.get(rec);
    const key = `${kind}|${seed ?? ''}|${JSON.stringify(rec)}`;
    let ok = vettedKey.get(key);
    if (ok === undefined) {
      try { kind === 'colony' ? RULES.colony(net.appPath(), seed, rec) : RULES[kind](net.appPath(), rec); ok = true; } catch { ok = false; }
      if (vettedKey.size > 4000) vettedKey.clear();
      vettedKey.set(key, ok);
    }
    vetted.set(rec, ok);
    return ok;
  }
  const colonyOf = (seed) => { const c = galaxy.colonies?.[seed]; return sound('colony', c, seed) ? c : undefined; };
  let peopleCache = {};
  const colScore = (seed, c) => score(seed, c.persona, c.nonces);
  const signBtn = document.getElementById('signBtn'), plantBtn = document.getElementById('plantBtn');

  // Our home, published when it changes (and once after sign-in), so other explorers see it.
  // shortcut: limits as in the contract (64 buildings, 64 creatures); older ones are left out.
  let homeTimer, lastHome = '';
  const lastCity = {}; // seed -> what was last published of that city
  function homeChanged() {
    clearTimeout(homeTimer);
    homeTimer = setTimeout(async () => {
      const H = app.st().home;
      if (!H || !me || !nick || level() < COLONY_BITS) return;
      // the contract takes 64 building parts and 64 creatures (the newest); `size` declares the whole home
      const pub = async (home, city, last) => {
        const built = home.built.flatMap((b) => partsOf(b).map((k) => [k, Math.round(b.x * 100)])).slice(-64), animals = home.animals.slice(-64), peace = !!app.st().home.peace, size = homeSize(home); // a city is as peaceful as the home
        const key = JSON.stringify([home.seed, built, animals, nick, peace, size]);
        if (key === last && galaxy.homes?.[city ? `${me}/${home.seed}` : me]) return last;
        const h = await net.publishHome({ nick, seed: home.seed, built, animals, peace, city, size, ante: anteHex() });
        galaxy.homes = { ...galaxy.homes, [homeKey(h)]: h };
        return key;
      };
      try {
        lastHome = await pub(H, false, lastHome);
        // a city is published once it has a building (the newest 8 are kept)
        for (const c of app.st().cities ?? []) if (c.built.length) lastCity[c.seed] = await pub(c, true, lastCity[c.seed]);
      } catch (e) { console.warn('home publish failed:', e); }
    }, 2000);
  }

  async function refreshGalaxy() {
    try { galaxy = await net.loadGalaxy(); update(); defend(); app.refresh(); } catch (e) { console.warn('galaxy unavailable:', e); }
  }

  // ---------------------------------------------------------------- sieges
  // Stay on another explorer's home to besiege it: a second miner, bound to that home and the day, takes
  // the honest rate while the siege lasts. Each 2 minutes of siege is a raider; the raid wins if the crew
  // beats the defence of the home as published. Peaceful homes (🕊) neither besiege nor get besieged,
  // except for a day after their owner besieged someone.
  const siegeBtn = document.getElementById('siegeBtn');
  let siege = null, resumed = ''; // siege: { target, day, miner }
  const raids = () => Object.values(galaxy.raids ?? {});
  const raidedLately = (persona) => raids().some((r) => r.attacker === persona && r.day >= today() - 1 && sound('raid', r));
  const peaceful = (h) => !!h?.peace && !raidedLately(h.persona);
  const crewOf = (r) => siegeCrew(seconds(raidScore(r)));
  const siegeKey = (target, day) => `siege:${target.slice(0, 16)}${target.slice(64).replaceAll('/', '~')}:${day}`; // a home or one of its cities
  /** The home on this planet we could besiege now, if any. */
  function victim() {
    const w = app.world(), H = app.st().home;
    if (!me || !nick || level() < COLONY_BITS || !H || H.peace) return null;
    const h = Object.values(galaxy.homes ?? {}).find((x) => x.seed === w.seed && x.persona !== me && x.built.length && sound('home', x) && !peaceful(x) && !galaxy.raids?.[`${me}|${homeKey(x)}|${today()}`]);
    return h ?? null;
  }
  const siegeHere = (h) => siege && h && siege.target === homeKey(h) && siege.day === today();
  const siegeScore = () => minerScore(siege.miner);
  setInterval(() => {
    if (!siege || document.visibilityState !== 'visible' || !siegeHere(victim())) return;
    const { target, day } = siege;
    mineWith(siege.miner, (i, n) => raidHash(target, me, day, i, n), Math.round(rate / 5));
  }, 200);
  setInterval(() => { if (siege) net.storePut(siegeKey(siege.target, siege.day), JSON.stringify(siege.miner)); }, 10_000);
  async function updateSiege() {
    const h = victim();
    siegeBtn.hidden = !h;
    if (!h) return;
    const k = siegeKey(homeKey(h), today());
    if (!siegeHere(h) && resumed !== k) {
      resumed = k; // a siege started earlier today (before a reload) carries on
      const raw = await net.storeGet(k);
      if (raw && !siegeHere(h)) siege = { target: homeKey(h), day: today(), miner: JSON.parse(raw) };
    }
    if (!siegeHere(h)) { siegeBtn.textContent = `⚔ Besiege ${h.nick}${h.city ? "'s city" : ''} (⚡${SIEGE.fuel} ⛏${SIEGE.ore})`; return; }
    const sc = siegeScore(), crew = sc === null ? 0 : siegeCrew(seconds(sc));
    siegeBtn.textContent = `⚔ Attack ${h.nick}: ${crew} raiders vs defence ${defence(h)}`;
  }
  setInterval(updateSiege, 1000);
  siegeBtn.onclick = async () => {
    const h = victim(), st = app.st();
    if (!h) return;
    if (!siegeHere(h)) {
      if (!canSiege(st)) return app.toast([`A siege needs ⚡${SIEGE.fuel} fuel and ⛏${SIEGE.ore} ore.`]);
      if (!confirm(`Besiege ${h.nick}'s ${h.city ? 'city' : civTitle(h).toLowerCase()} (defence ${defence(h)})? It costs ⚡${SIEGE.fuel} ⛏${SIEGE.ore}. Stay here: every ${SIEGE.minutesPerRaider} minutes another raider joins, then attack.`)) return;
      payForSiege(st); app.save();
      siege = { target: homeKey(h), day: today(), miner: newMiner() };
      return updateSiege();
    }
    const sc = siegeScore();
    if (sc === null || sc > MAX_SCORE) return app.toast(['The siege has only just begun: stay a few minutes more.']);
    siegeBtn.disabled = true;
    try {
      const r = await net.publishRaid({ nick, target: homeKey(h), day: siege.day, nonces: [...siege.miner.nonces], ante: anteHex() });
      galaxy.raids = { ...galaxy.raids, [raidKey(r)]: r }; siege = null;
      const crew = crewOf(r), d = defence(h);
      if (crew > d) { st.bag.ore += siegeLoot(crew); app.save(); }
      app.sfx(crew > d ? 'win' : 'lose');
      app.fx(...(crew > d ? ['shake'] : ['shake', 'hurt'])); // their walls break (shake) or your raiders are driven back (red too)
      app.toast([crew > d ? `⚔ Your ${crew} raiders broke ${app.esc(h.nick)}'s defence (${d}): ⛏${siegeLoot(crew)} taken.` : `⚔ ${app.esc(h.nick)}'s defence (${d}) held against your ${crew} raiders.`]);
    } catch (e) { app.toast([app.esc(e.message)]); }
    finally { siegeBtn.disabled = false; updateSiege(); }
  };
  /** Sieges of our home and cities we have not fought yet (from the last 2 days): fought like pirate raids. */
  function defend() {
    const st = app.st();
    if (!me || !st.home) return;
    const lines = [];
    let seen = false, fought = false, lost = false;
    for (const [H, target, city] of [[st.home, me, null], ...(st.cities ?? []).map((c) => [c, `${me}/${c.seed}`, c])]) {
      H.sieged ??= [];
      const fresh = raids().filter((r) => r.target === target && r.day >= today() - 2 && r.day <= today() && !H.sieged.includes(raidKey(r)) && sound('raid', r));
      for (const r of fresh) {
        seen = true;
        H.sieged = [...H.sieged, raidKey(r)].slice(-200);
        if (st.home.peace && !raidedLately(me)) continue; // peace is the persona's: cities follow the home
        const res = withHome(st, city, () => besieged(st, crewOf(r), Date.now(), raidKey(r)));
        if (!res) continue;
        fought = true; lost ||= !res.won;
        const where = city ? `your city ${app.esc(makeWorld(city.seed).name)}` : 'your home';
        lines.push(res.won ? `⚔ ${app.esc(r.nick)} besieged ${where} with ${res.crew} raiders: your defence (${res.defence}) held. ⛏${res.loot} from what they left.`
          : `⚔ ${app.esc(r.nick)} besieged ${where} with ${res.crew} raiders against your defence ${res.defence}.${res.damaged ? ` Your ${BUILDINGS[res.damaged].name} was damaged: repair it from 🏗 Build.` : ''} You are shielded for a day.`);
      }
    }
    if (!seen) return;
    app.save(); if (fought) app.raided(lost);
    if (lines.length) app.toast(lines);
  }

  async function loadMiner() {
    const w = app.world();
    if (!me || !w.sector) { miner = null; minerSeed = null; return; }
    // no miner while the new planet's one loads: the old one must not mine with this planet's seed
    miner = null; minerSeed = w.seed;
    const raw = await net.storeGet(storeKey(w.seed, me));
    if (minerSeed === w.seed) miner = raw ? JSON.parse(raw) : newMiner();
  }
  const saveMiner = () => miner && net.storePut(storeKey(minerSeed, me), JSON.stringify(miner));

  // Planets keep their generated name; the flag goes where the explorer stands (or stays put when defending).
  async function publish(x = app.cam()) {
    const w = app.world();
    const c = await net.publishColony(w.seed, { name: w.name, nick, x, nonces: [...miner.nonces], ante: anteHex() });
    galaxy.colonies[w.seed] = c; lastPublish = Date.now(); update(); app.refresh();
    return c;
  }

  // Background "time miner": runs while the planet is on screen. When the work wins the planet, the
  // Plant flag button appears; a colonist's own extra time is published quietly to defend the planet.
  // In a hidden tab it goes on only while auto-walking, mining for the time actually elapsed (hidden
  // tabs throttle timers to about once a second), so the rate stays the same honest one.
  let mined = performance.now();
  setInterval(() => {
    const now = performance.now(), ms = Math.min(2000, now - mined); mined = now;
    if (!miner || (document.visibilityState !== 'visible' && !app.walking()) || minerSeed !== app.world().seed || siegeHere(victim())) return; // a siege takes the whole rate
    mineSome(miner, minerSeed, me, Math.round((rate * (app.boost(minerSeed) ? 3 : 1)) * ms / 1000)); // a time shard triples the rate
  }, 200);
  setInterval(async () => {
    if (!miner) return;
    saveMiner();
    const seed = minerSeed, mine = minerScore(miner), col = colonyOf(seed);
    if (mine === null || mine > MAX_SCORE || !nick || level() < COLONY_BITS) return;
    try {
      if (col?.persona === me && mine * 5n < colScore(seed, col) * 4n && Date.now() - lastPublish > 60_000) await publish(col.x / 100); // 25% more time
    } catch (e) { console.warn('colony publish failed:', e); }
  }, 10_000);

  /** Exact time mined on the planet on screen (hashes / honest rate): it ticks, unlike the proof's estimate. */
  const timeHere = () => (miner && minerSeed === app.world().seed ? miner.next.reduce((x, y) => x + y, 0) / HASHES_PER_SECOND : 0);
  /** The time shown as the goal: about the minimum for a free planet, the colonist's for a taken one. */
  const owned = (seed) => Object.entries(galaxy.colonies ?? {}).filter(([k, c]) => c.persona === me && k !== seed).length;
  /** The score a flag here needs: the colony contract's limit for the colonies already held, or beating the colonist's. */
  const needed = (w, col) => { const lim = colonyLimit(owned(w.seed)); return col && colScore(w.seed, col) < lim ? colScore(w.seed, col) : lim; };
  const target = (w, col) => seconds(needed(w, col));
  /** Can the signed-in explorer plant a flag here now? The proof must pass the contract's rule, and the
   *  timer must have reached the goal shown, so what the player sees and the rule always agree. */
  function canPlant() {
    const w = app.world(), col = colonyOf(w.seed), mine = miner && minerSeed === w.seed ? minerScore(miner) : null;
    if (!me || !nick || mine === null || level() < COLONY_BITS || (col && col.persona === me) || timeHere() < target(w, col)) return false;
    return mine <= colonyLimit(owned(w.seed)) && (!col || mine < colScore(w.seed, col));
  }
  const held = () => Object.values(galaxy.colonies ?? {}).filter((c) => c.persona === me).length;
  const costHere = () => colonyCost(held(), !!colonyOf(app.world().seed));
  // Colonize at once: the missing work is done in a burst, and the time skipped is paid for (rushCost) on top of the flag.
  const rushBtn = document.getElementById('rushBtn');
  let rushing = false;
  const secondsLeft = () => { const w = app.world(); return Math.max(0, target(w, colonyOf(w.seed)) - timeHere()); };
  const rushExtra = () => rushCost(held(), !!colonyOf(app.world().seed), secondsLeft());
  const canRush = () => {
    const w = app.world(), col = colonyOf(w.seed);
    return !rushing && !!me && !!nick && level() >= COLONY_BITS && !!miner && minerSeed === w.seed && col?.persona !== me && !canPlant() && !siegeHere(victim());
  };
  setInterval(() => {
    const ready = canPlant();
    plantBtn.hidden = !ready;
    rushBtn.hidden = !canRush();
    if (!rushBtn.hidden) { const f = costHere(), x = rushExtra(); rushBtn.textContent = `⚡ ${colonyOf(app.world().seed) ? 'Take' : 'Colonize'} now (⛏${f.ore + x.ore} 🌿${f.plant + x.plant})`; }
    if (ready) { const c = costHere(); plantBtn.textContent = `${colonyOf(app.world().seed) ? '🚩 Take this planet' : '🚩 Plant flag'} (⛏${c.ore} 🌿${c.plant})`; }
  }, 1000);
  /** Plants the flag here (the proof must already pass `canPlant`), paying the flag and `extra` (the time skipped). */
  async function plant(extra = { ore: 0, plant: 0 }) {
    if (!canPlant()) return;
    const w = app.world(), col = colonyOf(w.seed);
    const flag = costHere(), cost = { ore: flag.ore + extra.ore, plant: flag.plant + extra.plant };
    if (!canColonize(app.st(), cost)) return app.toast([`A flag costs ⛏${cost.ore} ore and 🌿${cost.plant} plants (it grows with every colony you hold).`]);
    plantBtn.disabled = true;
    try {
      await publish();
      payColony(app.st(), cost); app.save();
      app.toast([col ? `🚩 You spent more time here than ${app.esc(col.nick)}: ${app.esc(w.name)} is now your colony!` : `🚩 Your flag flies on ${app.esc(w.name)}!`]);
    } catch (e) { app.toast([app.esc(e.message)]); }
    finally { plantBtn.disabled = false; }
  }
  plantBtn.onclick = () => plant();
  rushBtn.onclick = async () => {
    if (!canRush()) return;
    const w = app.world(), seed = w.seed, f = costHere(), x = rushExtra(), total = { ore: f.ore + x.ore, plant: f.plant + x.plant };
    if (secondsLeft() * HASHES_PER_SECOND > RUSH.maxHashes) return app.toast(['That planet took its colonist too long to take at once: stay on it instead.']);
    if (!canColonize(app.st(), total)) return app.toast([`Colonizing now costs ⛏${total.ore} ore and 🌿${total.plant} plants: the flag, and the time you skip.`]);
    if (!confirm(`${colonyOf(seed) ? 'Take' : 'Colonize'} ${w.name} now for ⛏${total.ore} 🌿${total.plant}? Your browser does the missing work in a burst (seconds to a minute). Nothing is spent if you leave the planet first.`)) return;
    rushing = true; rushBtn.hidden = true; app.toast(['⚡ Working on the proof…']);
    try {
      while (!canPlant()) {
        if (minerSeed !== app.world().seed) return app.toast(['You left the planet before the work was done: nothing was spent.']);
        mineSome(miner, seed, me, 10000);
        await new Promise((r) => setTimeout(r));
      }
      await plant(x);
    } finally { rushing = false; }
  };

  async function signedIn(persona) {
    me = persona;
    profile = await net.loadPersona(persona);
    // A key held here has no Viso contract: build its level here once, as Viso would.
    const sk = await net.localKey(persona);
    if (sk && !(profile?.bits >= COLONY_BITS)) {
      const slotKey = `ante:${persona.slice(0, 16)}`, unhex = (h) => Uint8Array.from(h.match(/../g).map((x) => parseInt(x, 16)));
      let ante = await net.storeGet(slotKey);
      if (!ante) {
        const bytes = await grindAnte(unhex(sk), COLONY_BITS, (n) => app.toast([`Building your explorer level… ${Math.min(99, Math.round((100 * n) / 2 ** COLONY_BITS))}%`]));
        ante = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
        await net.storePut(slotKey, ante);
        app.toast([`Explorer level ${anteBits(unhex(persona), bytes)} reached.`]);
      }
      const bytes = unhex(ante);
      profile = { name: profile?.name ?? '', avatar: profile?.avatar ?? null, ante: bytes, bits: anteBits(unhex(persona), bytes) };
    }
    // the Viso profile name, else a name chosen here
    nick = [...(profile?.name ?? '')].slice(0, 24).join('').trim().replaceAll('|', '/') || (await net.storeGet('nick')) || '';
    while (!nick) {
      const n = prompt('Your explorer name (shown on your colonies and the leaderboard, 1-24 characters):', '');
      if (n === null) break;
      if (validText('x', n.trim())) { nick = n.trim(); await net.storePut('nick', nick); }
    }
    await loadMiner(); update(); homeChanged();
  }

  function update() {
    signBtn.textContent = me ? 'Sign out' : 'Sign in';
  }
  /** Forgets the session (and a key made here); false if the player backed out. */
  async function signOutNow() {
    if (await net.localKey(me) && !confirm('Signing out forgets this key on this node. Did you back it up?')) return false;
    saveMiner(); me = null; nick = ''; profile = null; miner = null; minerSeed = null; // stop the miner before the session goes
    await net.signOut(); await net.storePut('nick', '');
    update(); app.refresh(); app.toast(['Signed out.']);
    return true;
  }

  signBtn.hidden = false;
  const signDlg = document.getElementById('signDlg');
  signBtn.onclick = () => (me ? signOutNow() : signDlg.showModal());
  document.getElementById('signClose').onclick = () => signDlg.close();
  document.getElementById('signViso').parentElement.hidden = !net.startSignIn; // the web version has no Viso
  document.getElementById('signViso').onclick = async () => { try { await net.startSignIn(); } catch (e) { app.toast([app.esc(e.message)]); } };
  const withKey = async (sk) => {
    signDlg.close();
    try { await signedIn(await net.createLocalIdentity(sk)); app.toast(['Signed in. Back up your key from the Atlas.']); } catch (e) { app.toast([app.esc(e.message)]); }
  };
  document.getElementById('signNew').onclick = () => withKey();
  document.getElementById('signImport').onclick = () => {
    const k = prompt('Your secret key (64 hexadecimal characters):')?.replace(/\s/g, '').toLowerCase();
    if (k === undefined) return;
    if (!/^[0-9a-f]{64}$/.test(k)) return app.toast(['A key is 64 hexadecimal characters.']);
    withKey(k);
  };

  // Viso callback
  if (q.has('viso') && net.finishSignIn) {
    try { await signedIn(await net.finishSignIn(q)); app.toast(['Signed in with Viso.']); }
    catch (e) { app.toast([app.esc(e.message)]); }
    for (const k of ['viso', 'pk', 'sig', 'challenge', 'ts']) q.delete(k);
    history.replaceState(null, '', location.pathname + (q.size ? '?' + q : '') + location.hash);
  } else {
    const s = await net.session();
    if (s) await signedIn(s.persona);
  }

  // Game progress lives in the node too, since the sandboxed page may have no localStorage.
  const saved = await net.storeGet('progress');
  if (saved) { const p = JSON.parse(saved); if ((p.count ?? 0) > (app.st().count ?? 0)) app.setSt(p); }
  setInterval(() => net.storePut('progress', JSON.stringify(app.st())), 15_000);

  net.onUpdate(refreshGalaxy);
  await refreshGalaxy();
  update();

  // ---------------------------------------------------------------- leaderboard
  const lbBtn = document.getElementById('lbBtn'), lbDlg = document.getElementById('lbDlg');
  function renderLeaderboard() {
    const mySize = () => [app.st().home, ...(app.st().cities ?? [])].reduce((a, h) => a + homeSize(h)[3], 0); // points of the home and cities
    const rows = new Map();
    const rowOf = (persona, nick) => rows.get(persona) ?? rows.set(persona, { nick, persona, t: 0, planets: [], home: null, cities: [] }).get(persona);
    // only worlds that still exist count: a collapse destroys homes, cities and colonies, though their records stay in the galaxy
    const alive = (seed) => !ageOf(seed)?.dead, colonies = Object.entries(galaxy.colonies ?? {}).filter(([seed]) => alive(seed));
    for (const [seed, c] of colonies) {
      const r = rowOf(c.persona, c.nick), t = seconds(colScore(seed, c));
      r.t += t; r.planets.push({ seed, name: makeWorld(seed).name, t, rec: c });
    }
    for (const h of Object.values(galaxy.homes ?? {}).filter((x) => alive(x.seed))) { const r = rowOf(h.persona, h.nick); if (h.city) r.cities.push(h); else { r.home = h; r.nick = h.nick; } }
    // the whole home as declared (`size`; older homes: what they list)
    const sizeOf = (h) => h?.size ?? (h ? homeSize(h) : [0, 0, 0, 0]), score = (r) => { r.size = [r.home, ...r.cities].map(sizeOf).reduce((a, s) => a.map((n, i) => n + s[i])); r.pts = r.size[3]; r.lv = levelFor(r.pts); }; // the home and the cities add up
    rows.forEach(score);
    // civilization first (level, then points), then colonies and time spent on them
    const rank = (a, b) => b.lv - a.lv || b.pts - a.pts || b.planets.length - a.planets.length || b.t - a.t;
    // the claims of the rows that will be shown are checked (a forged home or flag falls out and the list is ranked again)
    const vetRow = (r) => {
      if (r.vet) return;
      r.vet = true;
      if (r.home && !sound('home', r.home)) r.home = null;
      r.cities = r.cities.filter((c) => sound('home', c));
      r.planets = r.planets.filter((p) => sound('colony', p.rec, p.seed));
      r.t = r.planets.reduce((x, p) => x + p.t, 0); score(r);
    };
    let all = [...rows.values()].sort(rank);
    for (let round = 0; round < 8; round++) {
      const todo = all.slice(0, 20).filter((r) => !r.vet);
      if (!todo.length) break;
      todo.forEach(vetRow); all = all.filter((r) => !r.vet || r.home || r.cities.length || r.planets.length).sort(rank);
    }
    const av = (p) => { const u = avatar(p, renderLeaderboard); return u ? `<img class="av" src="${u}" alt="">` : `<span class="av" style="background:hsl(${hueOf(p)} 70% 55%)"></span>`; };
    const row = (r, rank) => `<li value="${rank}"${r.persona === me ? ' class="me"' : ''}><details><summary>${av(r.persona)}<b>${app.esc(r.nick)}</b>${r.persona === me ? ' (you)' : ''} — Lv ${r.lv} ${titleFor(r.lv)} · 👥 ${r.size[2]} · 🏗 ${r.size[0]} · 🚩 ${r.planets.length}${r.t ? `, ${fmt(r.t)}` : ''}</summary>
      <ul>${r.home ? `<li>🏠 <a href="#${r.home.seed}">${app.esc(makeWorld(r.home.seed).name)}</a> <small style="display:inline">${r.size[1]} creatures</small></li>` : ''}${r.cities.map((c) => `<li>🏙 <a href="#${c.seed}">${app.esc(makeWorld(c.seed).name)}</a></li>`).join('')}${r.persona === me && app.st().home && levelFor(mySize()) !== r.lv ? `<li><small style="display:inline">Lv ${levelFor(mySize())} at home: not published yet</small></li>` : ''}${r.planets.sort((a, b) => b.t - a.t).map((p) => `<li><a href="#${p.seed}">${app.esc(p.name)}</a> <small style="display:inline">${fmt(p.t)}</small></li>`).join('')}</ul></details></li>`;
    const mine = all.findIndex((r) => r.persona === me);
    if (mine >= 20) vetRow(all[mine]);
    document.getElementById('lbBody').innerHTML = all.length
      ? `<p><small>${all.length} explorers · ${colonies.length} colonies · ranked by civilization level (people, buildings, creatures, as each home declares them), then colonies and time. Worlds that collapsed do not count. Open a name to see their planets. On their worlds, homes show at most 64 buildings and 64 creatures.</small></p>
        <ol>${all.slice(0, 20).map((r, i) => row(r, i + 1)).join('')}</ol>
        ${mine >= 20 ? `<p>…</p><ol>${row(all[mine], mine + 1)}</ol>` : ''}
        ${me && mine < 0 ? '<p><small>You are not ranked yet: settle a home 🏠 or stay on a planet for a few minutes.</small></p>' : ''}`
      : '<p><small>Nobody yet. Settle a home 🏠 or stay on a planet for a few minutes to be the first.</small></p>';
    lbDlg.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => lbDlg.close()));
  }
  lbBtn.hidden = false;
  lbBtn.onclick = () => { renderLeaderboard(); lbDlg.showModal(); };
  document.getElementById('lbClose').onclick = () => lbDlg.close();
  net.onUpdate(() => { if (lbDlg.open) setTimeout(renderLeaderboard, 500); });


  const chatBtn = document.getElementById('chatBtn'), panel = document.getElementById('chat');
  const log = document.getElementById('chatLog'), form = document.getElementById('chatForm'), input = document.getElementById('chatText');
  let chat = { messages: {} }, seen = 0, open = false;
  try { open = localStorage.getItem('dw-chat-open') === '1'; } catch { /* sandbox */ }
  const visible = () => Object.values(chat.messages ?? {}).filter((m) => m.ts < Date.now() + 5 * 60_000 && m.ts > Date.now() - CHAT_LIVE && sound('message', m)).sort((a, b) => a.ts - b.ts).slice(-100);
  let ghosts = { key: '', at: 0, list: [] };
  const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  function card(world) {
    const [seed, pos] = world.split('@'), w = makeWorld(seed), col = colonyOf(seed);
    return `<a class="card" href="#${seed}${pos ? '@' + pos : ''}">🌍 <b>${app.esc(w.name)}</b> <span class="badge ${w.rarity}">${w.rarity}</span><br><small>${w.era} · ${w.civ} · ${w.fauna}${w.region ? ' · ' + w.region : ''}${col ? ' · colony of ' + app.esc(col.nick) : ''}</small></a>`;
  }
  function renderChat() {
    const msgs = visible(), atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const av = (p) => { const u = avatar(p, renderChat); return u ? `<img class="av" src="${u}" alt="">` : `<span class="av" style="background:hsl(${hueOf(p)} 70% 55%)"></span>`; };
    log.innerHTML = msgs.map((m) => `<li>${av(m.persona)}<b style="color:hsl(${hueOf(m.persona)} 80% 70%)">${app.esc(m.nick)}</b> <small>${time(m.ts)}</small><br>${app.esc(m.text).replace(/\n/g, '<br>')}${m.world ? card(m.world) : ''}</li>`).join('')
      || '<li><small>Nobody spoke in the last 15 minutes: the chat is live, old messages fade. Say hello, or share the world you are on.</small></li>';
    if (atBottom || !open) log.scrollTop = log.scrollHeight;
    if (open) seen = msgs.at(-1)?.ts ?? seen;
    const unread = msgs.filter((m) => m.ts > seen).length;
    chatBtn.textContent = unread ? `💬 Chat (${unread})` : '💬 Chat';
  }
  function setOpen(o) {
    open = o; panel.hidden = !o; chatBtn.setAttribute('aria-expanded', o);
    try { localStorage.setItem('dw-chat-open', o ? '1' : '0'); } catch { /* sandbox */ }
    renderChat(); if (o) input.focus();
  }
  async function refreshChat() { try { chat = await net.loadChat(); renderChat(); } catch (e) { console.warn('chat unavailable:', e); } }
  async function post(text, world) {
    if (!me || !nick) return app.toast(['Sign in to chat.']);
    if (level() < CHAT_BITS) return app.toast([`Your Viso persona level is ${level()}; chatting needs ${CHAT_BITS}. Raise it in Viso, then sign in again.`]);
    if (!textOk(text)) return app.toast(['Messages are 1-280 characters.']);
    form.querySelectorAll('button').forEach((b) => (b.disabled = true));
    try {
      const m = await net.postMessage(text, world, nick, anteHex());
      chat.messages[m.sig] = m; input.value = ''; renderChat(); log.scrollTop = log.scrollHeight;
    } catch (e) { app.toast([app.esc(e.message)]); }
    finally { form.querySelectorAll('button').forEach((b) => (b.disabled = false)); }
  }
  chatBtn.hidden = false;
  chatBtn.onclick = () => setOpen(!open);
  document.getElementById('chatHide').onclick = () => setOpen(false);
  form.onsubmit = (e) => { e.preventDefault(); post(input.value.trim(), ''); };
  document.getElementById('chatShare').onclick = () => {
    const w = app.world();
    if (!w.sector) return app.toast(['Only worlds on the star map can be shared.']);
    post(input.value.trim() || `Look at ${w.name}!`, `${w.seed}@${app.pos().toFixed(1)}`);
  };
  log.addEventListener('click', (e) => { if (e.target.closest('a.card') && innerWidth < 640) setOpen(false); });
  net.onUpdate(refreshChat);
  setInterval(renderChat, 60_000); // old messages fade out
  await refreshChat();
  setOpen(open);

  // ---------------------------------------------------------------- presence
  // Where we stand, republished at most every 20 s while we move and every minute while we stay (HERE_LIVE
  // is 2 minutes), so explorers on the same planet see each other. ☰ 👁 hides us: we then just fade out.
  const seenBtn = document.getElementById('seenBtn');
  let unseen = false, lastHere = { world: '', at: 0 };
  try { unseen = localStorage.getItem('dw-unseen') === '1'; } catch { /* sandbox */ }
  const setSeenBtn = () => { seenBtn.textContent = `👁 Visible to others: ${unseen ? 'off' : 'on'}`; seenBtn.setAttribute('aria-pressed', !unseen); };
  seenBtn.hidden = false; setSeenBtn();
  seenBtn.onclick = () => { unseen = !unseen; try { localStorage.setItem('dw-unseen', unseen ? '1' : '0'); } catch { /* sandbox */ } setSeenBtn(); };
  async function sayHere() {
    const w = app.world(), now = Date.now();
    if (unseen || !me || !nick || level() < CHAT_BITS || !w.sector || document.visibilityState !== 'visible') return;
    const x = app.pos(), [seed, px] = lastHere.world.split('@');
    const wait = seed !== w.seed ? 3000 : Math.abs(x - Number(px)) > 0.3 ? 20_000 : 60_000;
    if (now - lastHere.at < wait) return;
    lastHere = { world: `${w.seed}@${x.toFixed(1)}`, at: now };
    try { await net.postHere(lastHere.world, nick, anteHex()); } catch (e) { console.warn('presence not sent:', e); }
  }
  setInterval(sayHere, 3000);

  return {
    onWorld: () => { saveMiner(); loadMiner().then(update); update(); },
    /** Status line: your time here (ticking), the time to reach (minimum or the colonist's), readiness. */
    status(w) {
      if (!w.sector) return '';
      const col = colonyOf(w.seed), mineCol = col && col.persona === me, goal = target(w, col);
      const parts = [col ? (mineCol ? '🚩 Your colony' : `🚩 Colony of ${app.esc(col.nick)} (${fmt(goal)})`) : 'Uncolonized'];
      if (!me) parts.push(col ? `stay longer than ${fmt(goal)} to take it: sign in` : `stay ~${fmt(goal)} to colonize: sign in`);
      else if (!profile) parts.push('preparing your explorer…');
      else {
        const here = timeHere();
        parts.push(`🕒 You: ${fmt(here)}`);
        const b = app.st().boost;
        if (app.boost(w.seed)) parts.push(`⏳ ×3 for ${fmt((b.until - Date.now()) / 1000)}`);
        if (!mineCol) {
          parts.push(`🎯 ${col ? 'Beat ' : 'Colonize at ~'}${fmt(goal)}`);
          if (level() < COLONY_BITS) parts.push(`Viso level ${level()}/${COLONY_BITS}: raise it to colonize`);
          else if (canPlant()) parts.push('✅ Ready: plant your flag!');
          else if (here >= goal) parts.push('⏳ proof still settling, keep staying'); // the proof is noisier than the timer
        }
      }
      return parts.join(' · ') + ' · ';
    },
    /** Beacon of the planet's colony: position in layer coordinates, colour, label. */
    /** The planet's colony as drawn: flag position, colour, label and the colonist's people around it. */
    beacon(w) {
      const c = colonyOf(w.seed);
      if (!c) return null;
      const key = `${w.seed}|${c.persona}|${c.x}|${c.nonces}`;
      if (peopleCache.key !== key) peopleCache = { key, people: colonists(c.persona, w.seed, c.x / 100, seconds(colScore(w.seed, c)) / 60) };
      return { x: c.x / 100, hue: hueOf(c.persona), label: c.nick, people: peopleCache.people };
    },
    colonyOf,
    homeChanged,
    /** The common name of species or plant `id`: { name, nick } of its first namer, or null. */
    nameOf: (id) => { const n = galaxy.names?.[id]; return n && sound('name', n) ? n : null; },
    canName: () => !!me && !!nick && level() >= COLONY_BITS,
    async nameIt(id, name) {
      if (!validText('x', name) || galaxy.names?.[id]) throw new Error('Pick 1-24 characters, without "|"; it may already have a name.');
      const n = await net.publishName({ nick, id, name, ante: anteHex() });
      galaxy.names = { ...galaxy.names, [id]: n };
    },
    /** Explorers on this planet: those here now (presence, `live`), then those who shared a position here in the
     *  last minutes (chat) and are not live anywhere; newest per persona: { persona, nick, x, age 0..1, live }. */
    ghostsOn(seed) {
      if (ghosts.key !== seed || Date.now() - ghosts.at > 1000) {
        const now = Date.now(), at = (world) => { const [s, pos] = (world ?? '').split('@'), x = Number(pos); return s === seed && pos !== undefined && Number.isFinite(x) ? x : null; };
        const live = Object.values(chat.here ?? {}).filter((h) => sound('here', h) && h.persona !== me && h.ts > now - HERE_LIVE && h.ts < now + 5 * 60_000);
        const seen = new Set(live.map((h) => h.persona));
        ghosts = { key: seed, at: now, list: [
          ...live.flatMap((h) => (at(h.world) === null ? [] : [{ persona: h.persona, nick: h.nick, x: at(h.world), age: 0, live: true }])),
          ...visible().reverse().filter((m) => m.persona !== me && !seen.has(m.persona) && seen.add(m.persona)).flatMap((m) => {
            const x = at(m.world);
            return x === null ? [] : [{ persona: m.persona, nick: m.nick, x, age: Math.min(1, Math.max(0, (now - m.ts) / CHAT_LIVE)) }];
          }),
        ] };
      }
      return ghosts.list;
    },
    /** Other explorers' homes on this planet: { nick, persona, built: [kind, x], animals }. */
    /** Whether we hold the colony on this planet (a city can be founded there). */
    ownsColony: (seed) => !!me && colonyOf(seed)?.persona === me,
    /** Our colonies as [seed, flag x in screens]. */
    myColonies: () => Object.entries(galaxy.colonies ?? {}).filter(([seed, c]) => c.persona === me && colonyOf(seed)).map(([seed, c]) => [seed, c.x / 100]),
    /** Our home and cities as published: they outlive this browser's memory. */
    myHomes: () => Object.values(galaxy.homes ?? {}).filter((h) => h.persona === me && sound('home', h)),
    homesOn: (seed) => Object.values(galaxy.homes ?? {}).filter((h) => h.seed === seed && h.persona !== me && h.built.length && sound('home', h)),
    atlasHtml() {
      const mine = Object.entries(galaxy.colonies ?? {}).filter(([seed, c]) => c.persona === me && !ageOf(seed)?.dead); // the collapsed ones are under Lost worlds
      const av = (p) => { const u = avatar(p, () => {}); return u ? `<img class="av" src="${u}" alt="">` : `<span class="av" style="background:hsl(${hueOf(p)} 70% 55%)"></span>`; };
      return `<h3>Explorer</h3><p>${me ? `${av(me)}${app.esc(nick)} <small style="display:inline">${net.personaName(me).slice(0, 10)}… · Viso level ${level()} (colonies need ${COLONY_BITS}, chat ${CHAT_BITS})</small> <button id="signOutBtn">Sign out</button> <button id="backupBtn" hidden>Back up key</button>` : 'Not signed in: sign in to colonize planets and chat.'}</p>
        ${me ? `<p><canvas id="peoplePortrait" class="portrait" width="72" height="48" aria-hidden="true"></canvas>Your people: <b>${app.esc(makeSpecies(`people:${me}`, 0, false).name)}</b> <small style="display:inline">they settle around every flag you plant</small></p>` : ''}
        <h3>Your colonies <small>${mine.length}</small></h3>
        ${mine.length ? `<ul>${mine.map(([seed, c]) => `<li><a href="#${seed}">${app.esc(makeWorld(seed).name)}</a> <small style="display:inline">${fmt(seconds(colScore(seed, c)))}</small></li>`).join('')}</ul>` : '<p><small>Stay on a planet for a few minutes to colonize it.</small></p>'}
        ${q.has('admin') ? '<button id="blockBtn">Admin: block stars or personas</button>' : ''}`;
    },
    bindAtlas(dlg) {
      const pc = dlg.querySelector('#peoplePortrait');
      if (pc && me) drawCreature(pc.getContext('2d'), { kind: 'species', dna: makeSpecies(`people:${me}`, 0, false), speed: 1, seed: 1 }, 36, 44, 38,
        { color: `hsl(${hueOf(me)} 45% 45%)`, accent: `hsl(${hueOf(me)} 90% 70%)`, style: 'classic', lights: false, t: 0 });
      const bk = dlg.querySelector('#backupBtn');
      net.localKey(me ?? '').then((k) => { if (bk && k) { bk.hidden = false; bk.onclick = () => prompt('Your explorer key. Keep it somewhere safe: whoever has it plays as you, and without it you cannot get this explorer back.', k); } });
      const so = dlg.querySelector('#signOutBtn');
      if (so) so.onclick = async () => { if (await signOutNow()) dlg.close(); };
      const bb = dlg.querySelector('#blockBtn');
      if (bb) bb.onclick = async () => {
        const secret = prompt('Admin secret key (hex):'), list = prompt('Stars or persona keys to hide, comma-separated (replaces the list):', (galaxy.blocked?.list ?? []).join(','));
        if (secret && list !== null) try { await net.block(secret.trim(), list.split(',').map((x) => x.trim()).filter(Boolean)); app.toast(['Blocklist sent.']); } catch (e) { app.toast([app.esc(e.message)]); }
      };
    },
  };
}
