'use strict';
// Paiement en retard chez Meta. Nécessite TEST_DATABASE_URL (voir campagne.test.js)
const test = require('node:test'), assert = require('node:assert/strict');
const camp = require('../features/campagne/campagne.bot');
test('Paiement réglé : on reprend sans aucun doublon', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query('DROP TABLE IF EXISTS campagne_etat, campagne_envois, campagne_stop, campagne_reponses, campagne_video, campagne_statuts');
  const avis = [], vrai = global.fetch;
  global.fetch = async (u, o) => { avis.push(JSON.parse(o.body)); return { status: 200, json: async () => ({ messages: [{ id: 'a' }] }) }; };
  const init = () => camp.init({ pool, demarrer: false, isAdmin: () => false, adminPhone: '1', envoyerEmail: async () => {} });
  try {
    await init().pret; // campagne « prête » : rien à reprendre
    const id = camp.CAMPAGNE.id, P = '131042 Business eligibility payment issue';
    await pool.query(`UPDATE campagne_etat SET statut='en_cours' WHERE campagne=$1`, [id]);
    for (const [phone, prenom, nom, statut, erreur, wamid] of [
      ['1', 'Léa', 'Un', 'envoye', null, 'w1'], ['2', 'UN', 'Lea', 'erreur', P, 'w2'], // déjà reçu sous un autre numéro
      ['3', 'Dan', 'Deux', 'erreur', P, 'w3'], ['4', 'Dan', 'Deux', 'erreur', P, 'w4'], // deux numéros : un seul
      ['5', 'Eva', 'Trois', 'attente', null, null], ['6', 'Eva', 'Trois', 'erreur', P, 'w6'],
      ['7', 'Guy', 'Quatre', 'erreur', '131026 Undeliverable', 'w7'], ['8', 'Zoé', 'Cinq', 'erreur', P, 'w8'], // livré malgré tout
      ['9', '', '', 'erreur', P, 'w9'], ['91', 'Max', 'Six', 'retire', null, null], ['92', 'Max', 'Six', 'erreur', P, 'w92']])
      await pool.query('INSERT INTO campagne_envois (campagne,phone,prenom,nom,statut,erreur,wamid,envoye_le) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())', [id, phone, prenom, nom, statut, erreur, wamid]);
    await pool.query(`INSERT INTO campagne_statuts VALUES ('w8','delivered',NOW()),('w3','failed',NOW())`);
    const m = init(); await m.pret;
    const att = async () => (await pool.query(`SELECT phone FROM campagne_envois WHERE statut='attente' ORDER BY phone`)).rows.map(x => x.phone);
    assert.deepEqual(await att(), ['3', '5', '9']);
    assert.equal((await pool.query(`SELECT 1 FROM campagne_envois WHERE phone='3' AND envoye_le IS NULL AND wamid IS NULL`)).rows.length, 1);
    // Redémarrage : jamais une deuxième reprise
    await pool.query(`UPDATE campagne_envois SET statut='erreur', erreur=$1 WHERE phone='9'`, [P]);
    await init().pret; assert.deepEqual(await att(), ['3', '5']);
    // Nouveau refus pour paiement : pause, une seule alerte, la personne reste en attente
    await pool.query(`UPDATE campagne_envois SET statut='envoye', wamid='n'||phone WHERE phone IN ('3','5')`);
    await m.handleStatuses(['n3', 'n5'].map(i => ({ id: i, status: 'failed', biz_opaque_callback_data: 'campagne:' + id, errors: [{ code: 131042, title: 'x' }] })));
    assert.deepEqual(await att(), ['3', '5']);
    assert.equal((await pool.query('SELECT statut FROM campagne_etat WHERE campagne=$1', [id])).rows[0].statut, 'pause');
    assert.equal(avis.length, 1);
  } finally { global.fetch = vrai; await pool.end(); }
});
