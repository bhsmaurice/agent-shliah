'use strict';
// Nécessite une base Postgres de test : TEST_DATABASE_URL=postgres://… node --test tests/campagne.test.js
const test = require('node:test'), assert = require('node:assert/strict');
const camp = require('../features/campagne/campagne.bot');

test('CSV : en-tête, doublons et lignes sans numéro ignorés', () => {
  const r = camp.lireCSV('\uFEFFtelephone;prenom;nom\n0612345678;David;Test\n+33 6 12 34 56 78;Double;Test\n;Sans;Numero\n0698765432;"Léa";Test');
  assert.deepEqual(r.personnes.map(p => p.phone), ['33612345678', '33698765432']);
  assert.equal(r.personnes[1].prenom, 'Léa');
  assert.equal(r.ignores, 1);
});

test('STOP reconnu seulement quand il est seul', () => {
  for (const t of ['STOP', ' stop. ', 'Désabonner']) assert.ok(camp.RE_STOP.test(t));
  for (const t of ['Merci !', 'ne stop pas', 'stop à la pluie']) assert.ok(!camp.RE_STOP.test(t));
});

test('Parcours complet', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query(`DROP TABLE IF EXISTS campagne_etat, campagne_envois, campagne_stop, campagne_reponses, campagne_video, campagne_statuts, campagne_mots, contacts, conversations, sms_stop`);
  await pool.query(`CREATE TABLE contacts (phone TEXT UNIQUE, abonne_chabbat BOOLEAN, abonne_evenements BOOLEAN)`);
  await pool.query(`CREATE TABLE conversations (phone TEXT, question TEXT, reponse TEXT)`);
  await pool.query(`CREATE TABLE sms_stop (phone TEXT PRIMARY KEY)`);

  const ADMIN = '33700000000', meta = [], textes = [], boutons = [], mails = [];
  let reponseMeta = () => null, n = 0, depots = 0, chabbat = false;
  const vraiFetch = global.fetch, vraiDate = Date;
  global.fetch = async (url, o) => {
    if (String(url).endsWith('/media')) { depots++; return { status: 200, json: async () => ({ id: 'video1' }) }; }
    const c = JSON.parse(o.body); meta.push(c);
    const e = reponseMeta(c);
    return { status: e ? 400 : 200, json: async () => (e ? { error: e } : { messages: [{ id: 'wamid.' + (++n) }] }) };
  };
  let maintenant = new vraiDate('2026-12-24T18:00:00+01:00').getTime();
  global.Date = class extends vraiDate { constructor(...a) { super(...(a.length ? a : [maintenant])); } static now() { return maintenant; } };
  try {
    const m = camp.init({ pool, demarrer: false, delai: 0, isAdmin: f => f === ADMIN, adminPhone: ADMIN, phoneNumberId: 'x', whatsappToken: 'x',
      sendWhatsApp: async (to, t) => { textes.push([to, t]); }, sendWhatsAppButtons: async (to, t, b) => { boutons.push([t, b.map(x => x.id)]); },
      envoyerEmail: async e => { mails.push(e); }, enChabbat: async () => chabbat,
      downloadMedia: async () => ({ buffer: Buffer.from('telephone;prenom;nom\n' + Array.from({ length: 300 }, (_, i) => `336${String(10000000 + i)};P${i};N${i}`).join('\n')) }) });
    await m.pret;
    const compte = async s => (await pool.query(`SELECT COUNT(*)::int n FROM campagne_envois WHERE statut=$1`, [s])).rows[0].n;

    // Un inconnu ne peut rien commander
    assert.equal(await m.handleText('33611111111', 'campagne'), false);
    await m.handleBouton('33611111111', 'camp_oui');
    assert.equal(textes.length, 0);

    // Fichier → liste ; lancement refusé sans essai
    assert.equal(await m.handleDocument({ from: ADMIN, document: { id: '1', filename: 'campagne-liste.csv' } }), true);
    assert.equal(await compte('attente'), 300);
    assert.equal(await m.handleDocument({ from: ADMIN, document: { id: '1', filename: 'nigoun.mp3' } }), false);
    await m.handleBouton(ADMIN, 'camp_oui');
    assert.match(textes.at(-1)[1], /essai/);

    // Sans vidéo : pas d'essai. Une vidéo sans la légende « campagne » n'est pas pour nous
    await m.handleBouton(ADMIN, 'camp_essai');
    assert.match(textes.at(-1)[1], /vidéo manque/); assert.equal(meta.length, 0);
    assert.equal(await m.handleVideo({ from: ADMIN, video: { id: '9' } }), false);
    assert.equal(await m.handleVideo({ from: '33611111111', video: { id: '9', caption: 'campagne' } }), false);
    assert.equal(await m.handleVideo({ from: ADMIN, video: { id: '9', caption: 'Campagne' } }), true);

    // Modèle pas encore validé par Meta
    reponseMeta = () => ({ code: 132001, message: 'Template does not exist' });
    await m.handleBouton(ADMIN, 'camp_essai');
    assert.match(textes.at(-1)[1], /pas encore accepté/);
    reponseMeta = () => null;
    await m.handleBouton(ADMIN, 'camp_essai');
    assert.equal(meta.at(-1).to, ADMIN);
    assert.equal(meta.at(-1).template.name, 'fin_annee_2026_belle_annee');
    assert.equal(meta.at(-1).template.components[0].parameters[0].video.id, 'video1');

    // Confirmation demandée, puis rien avant dimanche 11 h
    await m.handleBouton(ADMIN, 'camp_lancer');
    assert.deepEqual(boutons.at(-1)[1], ['camp_oui', 'camp_annuler']);
    await pool.query(`INSERT INTO campagne_stop VALUES ('33610000005')`);
    await m.handleBouton(ADMIN, 'camp_oui');
    await new Promise(r => setTimeout(r, 100));
    assert.equal(await compte('envoye'), 0);

    // Dimanche 11 h 05, mais « Chabbat » : rien ; puis limite Meta : la personne reste en attente
    maintenant = new vraiDate('2026-12-27T11:05:00+01:00').getTime();
    chabbat = true; await camp.tour(); assert.equal(await compte('envoye'), 0); chabbat = false;
    reponseMeta = () => ({ code: 131048, message: 'limit' });
    await camp.tour(); assert.equal(await compte('attente'), 300);
    reponseMeta = () => null;
    await camp.tour(); assert.equal(await compte('envoye'), 0); // attend 1 h
    maintenant += 61 * 60 * 1000;

    // 240 maximum par 24 h, sans doublon
    await Promise.all([camp.tour(), camp.tour()]);
    assert.equal(await compte('envoye'), camp.MAX_24H);
    await camp.tour(); assert.equal(await compte('envoye'), camp.MAX_24H);

    // Envoi du jour fini : la suite 24 h après le premier message ; le lendemain, ça repart
    let j = await camp.jour(new Date());
    assert.equal(j.quoi, 'fini'); // les dates d'envoi viennent de la vraie horloge de la base
    assert.match(camp.phraseJour({ quoi: 'fini', partis: 240, suite: new vraiDate('2026-12-30T10:12:00Z') }), /fini : 240 .*\n.*mercredi.*11:12/);
    assert.equal((await camp.suivi()).jour.quoi, 'fini');
    const et = await camp.etapes('en_cours', new vraiDate());
    assert.equal(et[0].etat, 'fait'); assert.match(et[0].texte, /Tout est parti pour aujourd'hui : 240/);
    assert.match(et[1].texte, /^Environ 59 messages prévus : la fin$/); assert.equal(et.length, 2);

    // Réponse : l'admin est prévenu une seule fois, la personne reçoit un seul merci
    const msg = { id: 'r1', from: '33610000001', type: 'text', text: { body: 'Merci Rav <3' } };
    const merci = () => textes.filter(t => t[0] === msg.from).length;
    assert.equal(await m.handleMessage(msg), true); assert.equal(merci(), 1); assert.match(textes.at(-1)[1], /bien transmis au Rav Levi/);
    const avis = meta.at(-1); assert.equal(avis.to, ADMIN); assert.match(avis.text.body, /P1 N1/); assert.match(avis.text.body, /Merci Rav/);
    const avant = meta.length; assert.equal(await m.handleMessage(msg), true); assert.equal(meta.length, avant);
    // Même texte tout de suite après (répondeur automatique) : silence. Autre texte : le bot répond normalement
    assert.equal(await m.handleMessage({ ...msg, id: 'r1b' }), true); assert.equal(meta.length, avant); assert.equal(merci(), 1);
    // L'avis n'arrive pas (24 h) → e-mail, texte échappé
    const w = (await pool.query(`SELECT avis_wamid FROM campagne_reponses WHERE msg_id='r1'`)).rows[0].avis_wamid;
    await m.handleStatuses([{ id: w, status: 'failed', errors: [{ code: 131047 }] }]);
    assert.equal(mails.length, 1); assert.match(mails[0].html, /&lt;3/);
    // Quelqu'un hors campagne : on ne touche à rien
    assert.equal(await m.handleMessage({ id: 'r2', from: '33699999999', type: 'text', text: { body: 'stop' } }), false);

    // Suivi : reçu, lu, réponse ; les accusés des autres messages du bot sont ignorés
    const wa = (await pool.query(`SELECT wamid FROM campagne_envois WHERE phone='33610000001'`)).rows[0].wamid;
    const st = (id, status, o) => ({ id, status, timestamp: '1798365600', biz_opaque_callback_data: 'campagne:fin_annee_2026', ...o });
    await m.handleStatuses([st(wa, 'delivered'), st(wa, 'read'), st(wa, 'read'), { id: 'autre', status: 'read', timestamp: '1798365600' }]);
    assert.equal((await pool.query('SELECT COUNT(*)::int n FROM campagne_statuts')).rows[0].n, 2);
    const p1 = (await camp.suivi()).personnes.find(p => p.phone === '33610000001');
    assert.ok(p1.recu_le && p1.lu_le); assert.deepEqual(p1.reponses, ['Merci Rav <3', 'Merci Rav <3']);
    assert.equal((await camp.suivi()).personnes.length, 300);
    // Une autre campagne a son propre historique, sans les réponses de celle-ci
    await pool.query(`INSERT INTO campagne_etat (campagne, titre) VALUES ('pessah', 'Pessa''h')`);
    await pool.query(`INSERT INTO campagne_envois (campagne, phone, prenom) VALUES ('pessah', '33610000001', 'P1')`);
    const autre = await camp.suivi('pessah');
    assert.equal(autre.titre, "Pessa'h"); assert.equal(autre.personnes.length, 1); assert.equal(autre.personnes[0].reponses, null);
    assert.equal(autre.campagnes.length, 2);

    assert.equal(await m.handleMessage({ ...msg, id: 'r1c', text: { body: 'Quels sont les horaires ?' } }), false); assert.equal(merci(), 1);
    assert.equal(await m.handleMessage({ id: 'r1d', from: '33610000003', type: 'reaction', reaction: { emoji: '❤️' } }), false); assert.equal(textes.filter(t => t[0] === '33610000003').length, 0);

    // Réponse de l'admin : une seule fois, visible dans le fil, jamais à quelqu'un qui n'a pas écrit
    const nb = () => meta.filter(c => c.to === '33610000001' && c.type === 'text').length;
    assert.equal((await camp.repondre('fin_annee_2026', '33610000001', 'Avec plaisir', 'cle-aaaa')).ok, true);
    assert.equal((await camp.repondre('fin_annee_2026', '33610000001', 'Avec plaisir', 'cle-aaaa')).ok, true); assert.equal(nb(), 1);
    assert.equal((await camp.repondre('fin_annee_2026', '33610000009', 'x', 'cle-bbbb')).code, 404);
    reponseMeta = () => ({ code: 131047, message: 'x' });
    assert.equal((await camp.repondre('fin_annee_2026', '33610000001', 'non', 'cle-cccc')).code, 502); reponseMeta = () => null;
    let fil = (await camp.suivi()).personnes.find(p => p.phone === '33610000001').fil;
    assert.deepEqual(fil.filter(x => x.moi).map(x => x.texte), ['Avec plaisir']);
    await m.handleStatuses([{ id: (await pool.query('SELECT wamid FROM campagne_mots')).rows[0].wamid, status: 'failed', errors: [{ code: 131047 }] }]);
    fil = (await camp.suivi()).personnes.find(p => p.phone === '33610000001').fil; assert.match(fil.find(x => x.moi).erreur, /131047/);
    await pool.query(`UPDATE campagne_reponses SET created_at = created_at - INTERVAL '25 hours' WHERE phone='33610000003'`);
    assert.equal((await camp.repondre('fin_annee_2026', '33610000003', 'x', 'cle-dddd')).code, 409);

    // Suppression : disparaît de la page, ne revient pas si Meta renvoie le même message, revient si la personne réécrit
    assert.equal(await camp.supprimerMessages('fin_annee_2026', '33610000001'), true);
    const lui = async () => (await camp.suivi()).personnes.find(p => p.phone === '33610000001');
    assert.equal((await lui()).reponses, null); assert.deepEqual((await lui()).fil, []);
    await m.handleMessage(msg); assert.equal((await lui()).reponses, null);
    await m.handleMessage({ ...msg, id: 'r1z', text: { body: 'Encore moi' } }); assert.deepEqual((await lui()).fil.map(x => x.texte), ['Encore moi']);

    // STOP
    await pool.query(`INSERT INTO contacts VALUES ('33610000002', TRUE, TRUE)`);
    assert.equal(await m.handleMessage({ id: 'r3', from: '33610000002', type: 'text', text: { body: 'Stop' } }), true);
    assert.ok((await m.numerosStop()).has('33610000002'));
    assert.equal((await camp.repondre('fin_annee_2026', '33610000002', 'x', 'cle-eeee')).code, 409);
    assert.equal((await pool.query(`SELECT abonne_chabbat a FROM contacts`)).rows[0].a, false);

    // Retirée de la page : ne reçoit rien, même si la liste est renvoyée ; un message parti ne se retire pas
    assert.equal(await camp.retirer('fin_annee_2026', '33610000290', true), true);
    assert.equal(await camp.retirer('fin_annee_2026', '33610000291', true), true);
    assert.equal(await camp.retirer('fin_annee_2026', '33610000291', false), true);
    assert.equal(await camp.retirer('fin_annee_2026', '33610000001', true), false);
    await m.handleDocument({ from: ADMIN, document: { id: '1', filename: 'campagne-liste.csv' } });
    assert.equal(await compte('retire'), 1);

    // Le lendemain : la suite, sauf la personne STOP et la personne retirée
    await pool.query(`UPDATE campagne_envois SET envoye_le = envoye_le - INTERVAL '25 hours' WHERE envoye_le IS NOT NULL`);
    maintenant += 24 * 3600 * 1000;
    await camp.tour();
    assert.equal(await compte('envoye'), 298);
    assert.equal(await camp.retirer('fin_annee_2026', '33610000290', false), false); // campagne finie
    assert.equal((await pool.query(`SELECT statut FROM campagne_envois WHERE phone='33610000005'`)).rows[0].statut, 'attente');
    assert.equal((await pool.query(`SELECT statut FROM campagne_etat WHERE campagne='fin_annee_2026'`)).rows[0].statut, 'finie');
    const cibles = meta.filter(c => c.type === 'template' && c.to !== ADMIN).map(c => c.to);
    assert.equal(new Set(cibles).size, 298); assert.ok(!cibles.includes('33610000290') && cibles.includes('33610000291'));
    assert.ok(meta.filter(c => c.type === 'template').every(c => c.template.components[0].parameters[0].video.id === 'video1'));
    assert.equal(depots, 1); // déposée une seule fois
  } finally { global.fetch = vraiFetch; global.Date = vraiDate; await pool.end(); }
});
