'use strict';
// Бои: сколько атак и нокаутов за партию и как часто побеждает каждый тип оружия (фишки)
const fs = require('fs'), path = require('path');
const { Game } = require('../game'); const { botAction } = require('../bot');
const cfg = f => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', f), 'utf8'));
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const N = Number(process.argv[2]) || 300;
const map = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'maps', '0-rento.json')));
const TOK = { ram: 'car', rocket: 'rocket', claws: 'cat', curse: 'pumpkin', tax: 'crown', magic: 'mage', blade: 'knight', shot: 'pawn' };
const W = Object.keys(TOK); const st = {}; for (const w of W) st[w] = { games: 0, wins: 0 };
let atk = 0, ko = 0, fin = 0;
const o = Game.prototype.attack; Game.prototype.attack = function (p, t) { o.call(this, p, t); atk++; ko += this.lastAttack.ko.length; };
for (let s = 1; s <= N; s++) {
  let t = 0;
  const g = new Game({ board: map.board, rules: { ...cfg('rules.json'), ...(map.rules || {}), maxRounds: 40 }, cards: { ...cfg('cards.json'), ...(map.cards || {}) }, rng: mulberry32(s * 13), now: () => t });
  const n = 2 + (s % 3);
  const host = g.addPlayer('Хост'); for (let i = 1; i < n; i++) g.addPlayer('Бот' + i, { bot: true });
  g.players[0].bot = true;
  for (let i = 0; i < n; i++) { g.players[i].hero = 'banker'; g.players[i].token = TOK[W[(s + i * 3) % W.length]]; }
  g.start(host);
  for (const p of g.players) st[g.weaponOf(p)].games++;
  let steps = 0;
  while (g.phase !== 'finished' && steps++ < 30000) {
    let acted = false;
    for (const p of g.players) { const a = botAction(g, p.id); if (a) { try { g.act(p.id, a); acted = true; } catch (e) {} break; } }
    if (!acted) { const p = g.cur(); try { g.act(p.id, { type: g.phase === 'done' ? 'end_turn' : 'roll' }); } catch (e) { t += 60000; g.tick(); } }
  }
  if (g.phase === 'finished') { fin++; const w = g.player(g.winner) || g.places()[0]; if (w) st[g.weaponOf(w)].wins++; }
}
console.log('партий', fin, '/', N, '| атак за партию', (atk / N).toFixed(1), '| нокаутов за партию', (ko / N).toFixed(2));
for (const w of W) console.log(Game.WEAPONS[w].name.padEnd(10), 'побед', (100 * st[w].wins / st[w].games).toFixed(1) + '%', `(${st[w].games})`);
