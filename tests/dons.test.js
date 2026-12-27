'use strict';
// TEST_DATABASE_URL=postgres://… node --test tests/dons.test.js (noms et numéros inventés)
const test = require('node:test'), assert = require('node:assert/strict');
const dons = require('../features/dons/dons.bot');

test('Un don se lit simplement', () => {
  const d = dons.lireDon({ source: 'WEB', name: 'Don pour B"H S Maurice', amount: 5050, abo: null, info: { prenom: ' Jean ', nom: 'Test' }, facturation: { raison: 'Société ' } });
  assert.deepEqual([d.montant, d.nom, d.societe, d.motif, d.mensuel], [50.5, 'Jean Test', 'Société', 'Don en ligne', false]);
  assert.equal(dons.lireDon({ source: 'BORNE', amount: 100, abo: 'x' }).nom, 'Sans nom');
});

test('Parcours complet', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { Pool } = require('pg'), express = require('express');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query('DROP TABLE IF EXISTS dons_mercis, dons_rappels, community_followup');
  await pool.query('CREATE TABLE community_followup (phone TEXT PRIMARY KEY, attendance TEXT)');
  await pool.query(`INSERT INTO community_followup VALUES ('33600000001','never'),('33600000002','regular'),('33600000004','stop')`);
  process.env.KEHILA_API_KEY = 'x';
  const abo = (tel, prenom, plus) => ({ active: true, recurrentType: 'MONTH', payload: { type: 'CAMPAGNE', amount: 10000, info: { prenom, nom: 'Test', tel }, facturation: { ville: 'Ailleurs' } }, ...plus });
  const abos = [abo('06 00 00 00 01', 'Ari'), abo('+33600000001', 'Ari'), abo('0600000002', 'Ben'), abo('0600000003', 'Gad'), abo('0600000004', 'Dan'), abo('0700000000', 'Admin'), abo('', 'Sans')];
  let refus = false;
  const appels = [];
  const fetcher = async (url, o) => { appels.push(o.method); if (refus) return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ success: true, data: url.includes('abonnements') ? abos : [
      { type: 'GENERAL', state: 'COMPLETED', devise: 'eur', amount: 200, name: 'x', datetime: '2026-12-27T10:00:00Z', info: { prenom: 'Un', nom: 'Direct' } },
      { type: 'CAMPAGNE', state: 'COMPLETED', devise: 'eur', amount: 10000, abo: 'a', name: 'x', datetime: '2026-12-27T09:00:00Z', info: { prenom: 'Un', nom: 'Mensuel' } },
      { type: 'FORM', state: 'COMPLETED', devise: 'eur', amount: 3000, name: 'x', datetime: '2026-12-27T08:00:00Z', info: { prenom: 'Une', nom: 'Inscription' } }] }) }; };
  const ADMIN = '33700000000', textes = [], boutons = [], avis = [], app = express(); app.use(express.json());
  const m = dons.init({ app, pool, fetcher, demarrer: false, adminPassword: 'secret', adminPhone: ADMIN, publicBaseUrl: 'https://bot', isAdmin: f => f === ADMIN, enChabbat: async () => null,
    sendWhatsApp: async (to, t) => textes.push([to, t]), sendWhatsAppButtons: async (to, t, b) => boutons.push(b), prevenir: async (to, t) => avis.push(t) });
  await m.pret;
  const srv = app.listen(0), base = `http://127.0.0.1:${srv.address().port}/admin/dons`;
  try {
    // Personne d'autre que l'admin
    assert.equal(await m.handleText('33611111111', 'dons'), false);
    await m.handleBouton('33611111111', 'don_merci'); assert.equal(textes.length, 0);
    assert.equal(await m.handleText(ADMIN, 'merci pour les dons'), false);

    await m.handleText(ADMIN, 'Dons');
    assert.match(textes.at(-1)[1], /Un Direct[\s\S]*Un Mensuel/); assert.doesNotMatch(textes.at(-1)[1], /Inscription/);
    await m.handleBouton(ADMIN, 'don_direct'); assert.doesNotMatch(textes.at(-1)[1], /Un Mensuel/);
    for (const b of boutons.flat()) assert.ok(b.title.length <= 20, b.title);

    // Classement : jamais venu → à remercier ; régulier → non ; stop, admin, sans numéro → absents ; deux dons → une personne
    let g = await dons.mensuels();
    assert.deepEqual(g.map(x => [x.prenom, x.vient, x.aRemercier, x.montant]).sort(), [['Ari', false, true, 200], ['Ben', true, false, 100], ['Gad', null, false, 100]]);

    await m.handleText(ADMIN, 'remercier');
    assert.match(textes.at(-1)[1], /Ari Test[\s\S]*wa\.me\/33600000001\?text=Chalom%20Ari/);

    // Rappel : premier dimanche du mois seulement, une seule fois
    assert.equal(await dons.rappel(new Date('2027-01-04T12:00:00+01:00')), false);
    assert.equal(await dons.rappel(new Date('2027-01-03T09:00:00+01:00')), false);
    assert.equal(await dons.rappel(new Date('2027-01-03T12:00:00+01:00')), true);
    assert.equal(await dons.rappel(new Date('2027-01-03T13:00:00+01:00')), false);
    assert.equal(avis.length, 1);

    await m.handleBouton(ADMIN, 'don_fait_33600000001');
    g = (await dons.mensuels()).find(x => x.prenom === 'Ari');
    assert.equal(g.aRemercier, false); assert.match(g.texte, /petite pensée/);

    // Page
    const H = { 'X-Admin-Password': 'secret', 'Content-Type': 'application/json' };
    assert.equal((await fetch(base + '/derniers')).status, 401);
    assert.equal((await fetch(base + '/derniers', { headers: { 'X-Admin-Password': 'faux' } })).status, 401);
    assert.equal((await (await fetch(base + '/derniers', { headers: H })).json()).dons.length, 2);
    await fetch(base + '/vient', { method: 'POST', headers: H, body: JSON.stringify({ phone: '33600000003', vient: false }) });
    await fetch(base + '/ajouter', { method: 'POST', headers: H, body: JSON.stringify({ phone: '06 00 00 00 09', prenom: 'Allo', nom: 'Test' }) });
    assert.equal((await fetch(base + '/ajouter', { method: 'POST', headers: H, body: JSON.stringify({ phone: '12', prenom: 'X' }) })).status, 400);
    assert.deepEqual((await dons.mensuels()).filter(x => x.aRemercier).map(x => x.prenom).sort(), ['Allo', 'Gad']);

    // Clé sans le droit : message clair, et Keila n'est jamais modifié
    refus = true; await m.handleText(ADMIN, 'dons'); assert.match(textes.at(-1)[1], /pas encore le droit/);
    assert.ok(appels.every(x => x === 'GET'));
  } finally { srv.close(); await pool.end(); }
});
