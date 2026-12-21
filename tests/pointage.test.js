'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { _test: P } = require('../features/pointage/pointage.bot');

test('Commandes de l\'employée', () => {
  assert.equal(P.parseCommande('Arrivée').cmd, 'arrivee');
  assert.equal(P.parseCommande("J'arrive !").cmd, 'arrivee');
  assert.equal(P.parseCommande('Départ').cmd, 'depart');
  assert.equal(P.parseCommande('je pars').cmd, 'depart');
  assert.deepEqual(P.parseCommande('Pointer synagogue'), { cmd: 'pointer', lieu: 'Beth Habad' });
  assert.equal(P.parseCommande('Pointer chez Mme Cohen').lieu, null);
  assert.equal(P.parseCommande("I'm coming").cmd, 'arrivee');
  assert.equal(P.parseCommande('I left at 4:30 pm').heure, '16:30');
  assert.equal(P.parseCommande('je suis parti à 16h30').heure, '16:30');
  assert.equal(P.parseCommande('Im coming now').lieu, null);
  assert.equal(P.parseCommande('pointer').lieu, null);
  assert.deepEqual(P.parseCommande('fait 1 et 3').numeros, [1, 3]);
  assert.equal(P.parseCommande('fait tout').tout, true);
  assert.equal(P.parseCommande('fait'), null);
  assert.equal(P.parseCommande('tâches').cmd, 'taches');
  assert.equal(P.parseCommande('planning').cmd, 'planning');
  assert.equal(P.parseCommande('heures').cmd, 'heures');
  assert.equal(P.parseCommande('qu\'est-ce que je dois faire ?'), null);
});

test('Messages en anglais', () => {
  for (const [t, c] of [["I'm here", 'arrivee'], ['Im going', 'depart'], ["I’m leaving", 'depart'], ['bye', 'depart'], ['tasks', 'taches'], ['schedule', 'planning'], ['hours', 'heures'], ['hi', 'aide']]) assert.equal(P.parseCommande(t).cmd, c, t);
  assert.deepEqual(P.parseCommande('done 1 3').numeros, [1, 3]);
  assert.equal(P.parseCommande('done all').tout, true);
  assert.equal(P.TACHES_GRAND_LOCAL.length, 8);
});

test('Planning type = 35 h', () => {
  const m = P.PLANNING_TYPE.reduce((s, [, , d, f]) => s + P.minHHMM(f) - P.minHHMM(d), 0);
  assert.equal(m, 35 * 60);
  assert.equal(P.lieuDepuisTexte('chez Claude'), 'Chez Claude');
});

test('Durées, jours et numéros', () => {
  assert.equal(P.duree(125), '2h05');
  assert.equal(P.duree(0), '0h00');
  assert.equal(P.jourSemaine('2026-12-18'), 5); // vendredi
  assert.equal(P.jourSemaine('2026-12-20'), 7); // dimanche
  assert.equal(P.tel9('+33 6 12 34 56 78'), '612345678');
  assert.equal(P.tel9('0612345678'), '612345678');
  assert.equal(P.minHHMM('08:30'), 510);
});
