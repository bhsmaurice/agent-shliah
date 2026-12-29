'use strict';
// ═══════════════════════════════════════════════════════════════
// CAMPAGNE — envoi d'un modèle WhatsApp validé par Meta à une liste
//
//  L'admin écrit « campagne » au bot → état + boutons
//      🧪 Essai sur moi · 🚀 Lancer · ⏸️ Pause
//  L'admin envoie une vidéo avec la légende « campagne » → la vidéo du message
//  L'admin envoie un fichier CSV dont le nom contient « campagne »
//      → la liste des destinataires (colonnes telephone;prenom;nom)
//
//  • 240 nouvelles personnes maximum par 24 h (limite Meta : 250)
//  • de 10 h à 20 h, jamais pendant Chabbat et Yom Tov
//  • jamais deux fois à la même personne
//  • STOP : la personne ne reçoit plus rien
//  • chaque réponse est transmise à l'admin (WhatsApp, sinon e-mail)
//
//  Aucun numéro dans ce dépôt : la liste vit dans la base de données.
// ═══════════════════════════════════════════════════════════════
const { normaliserTel, telLisible } = require('../sms/sms.core');

const CAMPAGNE = {
  // Nouvelle campagne = nouvel « id » et nouveau « titre » : l'ancienne reste dans l'historique de l'admin
  id: 'fin_annee_2026',
  titre: "Fin d'année 2026",
  modele: 'fin_annee_2026_belle_annee',
  video: true, // le modèle a une vidéo en haut
  langue: 'fr',
  pasAvant: new Date('2026-12-27T11:00:00+01:00'),
  pasApres: new Date('2026-12-31T16:00:00+01:00'),
};
const MAX_24H = 240, HEURE_DEBUT = 10, HEURE_FIN = 20;
const LIMITE_ATTEINTE = new Set([4, 80007, 130429, 131048, 131056]);
const RE_STOP = /^\s*(stop|d[ée]sabonner|d[ée]sinscrire|me d[ée]sabonner)\s*[.!]*\s*$/i;

const MERCI = 'Merci beaucoup pour votre message ! Il est bien transmis au Rav Levi 🤍';

let ctx = null, enCours = false, repriseApres = 0;
const q = (sql, args) => ctx.pool.query(sql, args);

async function ensureDB() {
  await q(`CREATE TABLE IF NOT EXISTS campagne_etat (campagne TEXT PRIMARY KEY, statut TEXT NOT NULL DEFAULT 'prete', essai_ok BOOLEAN DEFAULT FALSE)`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_envois (
    campagne TEXT, phone TEXT, prenom TEXT, nom TEXT, statut TEXT NOT NULL DEFAULT 'attente',
    wamid TEXT, erreur TEXT, envoye_le TIMESTAMPTZ, a_repondu BOOLEAN DEFAULT FALSE, PRIMARY KEY (campagne, phone))`);
  await q(`ALTER TABLE campagne_etat ADD COLUMN IF NOT EXISTS essai_modele TEXT`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_statuts (wamid TEXT, statut TEXT, le TIMESTAMPTZ, erreur TEXT, PRIMARY KEY (wamid, statut))`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_video (campagne TEXT PRIMARY KEY, contenu BYTEA NOT NULL, media_id TEXT, media_le TIMESTAMPTZ)`);
  await q(`CREATE INDEX IF NOT EXISTS campagne_envois_wamid ON campagne_envois (wamid)`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_stop (phone TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_reponses (msg_id TEXT PRIMARY KEY, phone TEXT, avis TEXT, avis_wamid TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await q(`ALTER TABLE campagne_reponses ADD COLUMN IF NOT EXISTS texte TEXT`);
  await q(`ALTER TABLE campagne_reponses ADD COLUMN IF NOT EXISTS campagne TEXT`);
  await q(`CREATE TABLE IF NOT EXISTS campagne_mots (cle TEXT PRIMARY KEY, campagne TEXT, phone TEXT, texte TEXT, wamid TEXT, erreur TEXT, le TIMESTAMPTZ DEFAULT NOW())`);
  await q(`ALTER TABLE campagne_reponses ADD COLUMN IF NOT EXISTS supprime BOOLEAN DEFAULT FALSE`);
  await q(`ALTER TABLE campagne_envois ADD COLUMN IF NOT EXISTS remercie BOOLEAN DEFAULT FALSE`);
  await q(`ALTER TABLE campagne_etat ADD COLUMN IF NOT EXISTS titre TEXT`);
  await q(`ALTER TABLE campagne_etat ADD COLUMN IF NOT EXISTS creee_le TIMESTAMPTZ DEFAULT NOW()`);
  await q(`ALTER TABLE campagne_etat ADD COLUMN IF NOT EXISTS reprise_paiement BOOLEAN DEFAULT FALSE`);
  await q(`INSERT INTO campagne_etat (campagne, titre) VALUES ($1,$2) ON CONFLICT (campagne) DO UPDATE SET titre=EXCLUDED.titre`, [CAMPAGNE.id, CAMPAGNE.titre]);
  await reprendrePaiement();
}

// Une seule fois : remet en attente les personnes refusées par Meta pour un paiement en retard (131042).
// Jamais quelqu'un dont le message est arrivé, ni un nom déjà contacté, en attente ou retiré sous un autre numéro.
const cleNom = p => [p.prenom, p.nom].join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z]+/).filter(Boolean).sort().join(' ');
async function reprendrePaiement() {
  const c = await ctx.pool.connect();
  try {
    await c.query('BEGIN');
    const u = await c.query(`UPDATE campagne_etat SET reprise_paiement=TRUE WHERE campagne=$1 AND statut IN ('en_cours','pause') AND NOT COALESCE(reprise_paiement, FALSE) RETURNING campagne`, [CAMPAGNE.id]);
    if (u.rows.length) {
      const { rows } = await c.query('SELECT phone, prenom, nom, statut, erreur, wamid FROM campagne_envois WHERE campagne=$1 ORDER BY phone FOR UPDATE', [CAMPAGNE.id]);
      const livres = new Set((await c.query(`SELECT wamid FROM campagne_statuts WHERE statut IN ('delivered','read')`)).rows.map(x => x.wamid));
      const bloque = p => p.statut === 'erreur' && /^131042\b/.test(p.erreur || '') && !livres.has(p.wamid);
      const pris = new Set(rows.filter(p => ['envoi', 'envoye', 'attente', 'retire'].includes(p.statut) || livres.has(p.wamid)).map(cleNom).filter(Boolean));
      const remettre = [];
      for (const p of rows.filter(bloque)) {
        const k = cleNom(p);
        if (k && pris.has(k)) continue;
        if (k) pris.add(k);
        remettre.push(p.phone);
      }
      await c.query(`UPDATE campagne_envois SET statut='attente', erreur=NULL, wamid=NULL, envoye_le=NULL WHERE campagne=$1 AND statut='erreur' AND phone=ANY($2::text[])`, [CAMPAGNE.id, remettre]);
      console.log(`Campagne : ${remettre.length} personnes remises en attente (paiement réglé)`);
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

// ─── WhatsApp ─────────────────────────────────────────────────
async function appelMeta(corps) {
  const r = await fetch(`https://graph.facebook.com/v25.0/${ctx.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ctx.whatsappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...corps }),
    signal: AbortSignal.timeout(20000),
  });
  const d = await r.json().catch(() => ({}));
  const wamid = d.messages && d.messages[0] && d.messages[0].id;
  if (wamid) return { ok: true, wamid };
  const e = d.error || {};
  return { ok: false, code: Number(e.code) || 0, erreur: `${e.code || r.status} ${e.message || 'réponse inattendue'}`.slice(0, 300) };
}
// La vidéo est déposée une fois chez Meta (gardée 30 jours), puis réutilisée pour tout le monde
async function preparerVideo() {
  if (!CAMPAGNE.video) return null;
  const v = (await q(`SELECT media_id, media_le > NOW() - INTERVAL '20 days' AS valable FROM campagne_video WHERE campagne=$1`, [CAMPAGNE.id])).rows[0];
  if (!v) throw new Error('la vidéo manque. Envoie-la-moi avec la légende « campagne ».');
  if (v.media_id && v.valable) return v.media_id;
  const { contenu } = (await q('SELECT contenu FROM campagne_video WHERE campagne=$1', [CAMPAGNE.id])).rows[0];
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('file', new Blob([contenu], { type: 'video/mp4' }), 'campagne.mp4');
  const res = await fetch(`https://graph.facebook.com/v25.0/${ctx.phoneNumberId}/media`, {
    method: 'POST', headers: { Authorization: `Bearer ${ctx.whatsappToken}` }, body: form, signal: AbortSignal.timeout(60000),
  });
  const d = await res.json().catch(() => ({}));
  if (!d.id) throw new Error('Meta refuse la vidéo : ' + ((d.error && d.error.message) || res.status));
  await q('UPDATE campagne_video SET media_id=$2, media_le=NOW() WHERE campagne=$1', [CAMPAGNE.id, d.id]);
  return d.id;
}
// biz_opaque_callback_data : Meta le renvoie avec « reçu » et « lu », pour reconnaître la campagne
const envoyerModele = (to, videoId) => appelMeta({ to, type: 'template', biz_opaque_callback_data: 'campagne:' + CAMPAGNE.id, template: {
  name: CAMPAGNE.modele, language: { code: CAMPAGNE.langue },
  ...(videoId ? { components: [{ type: 'header', parameters: [{ type: 'video', video: { id: videoId } }] }] } : {}),
} });

// ─── Liste ────────────────────────────────────────────────────
function lireCSV(texte) {
  const vus = new Map();
  let ignores = 0;
  const lignes = String(texte || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  lignes.forEach((ligne, i) => {
    const [tel, prenom, nom] = ligne.split(/[;,\t]/).map(c => c.trim().replace(/^"|"$/g, ''));
    const p = normaliserTel(tel);
    if (!p) { if (i > 0) ignores++; return; }
    if (!vus.has(p)) vus.set(p, { phone: p, prenom: prenom || '', nom: nom || '' });
  });
  return { personnes: [...vus.values()], ignores };
}

async function importer(texte) {
  const { personnes, ignores } = lireCSV(texte);
  if (!personnes.length) return { nb: 0, ignores };
  // La nouvelle liste remplace les personnes en attente ; celles déjà contactées restent
  await q(`DELETE FROM campagne_envois WHERE campagne=$1 AND statut='attente'`, [CAMPAGNE.id]);
  await q(`INSERT INTO campagne_envois (campagne, phone, prenom, nom)
           SELECT $1, * FROM UNNEST($2::text[], $3::text[], $4::text[]) ON CONFLICT DO NOTHING`,
    [CAMPAGNE.id, personnes.map(p => p.phone), personnes.map(p => p.prenom), personnes.map(p => p.nom)]);
  return { nb: personnes.length, ignores };
}

// ─── Envoi ────────────────────────────────────────────────────
function heureParis(d) { return Number(new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Paris' }).formatToParts(d).find(p => p.type === 'hour').value); }

async function peutEnvoyer(now = new Date()) {
  if (now < CAMPAGNE.pasAvant || now > CAMPAGNE.pasApres || now.getTime() < repriseApres) return false;
  const h = heureParis(now);
  if (h < HEURE_DEBUT || h >= HEURE_FIN) return false;
  return !(await ctx.enChabbat(now));
}

async function statut() { return (await q('SELECT statut, (essai_ok AND essai_modele=$2) AS essai_ok FROM campagne_etat WHERE campagne=$1', [CAMPAGNE.id, CAMPAGNE.modele])).rows[0] || { statut: 'prete', essai_ok: false }; }
const changer = s => q('UPDATE campagne_etat SET statut=$2 WHERE campagne=$1', [CAMPAGNE.id, s]);

// Où en est l'envoi du jour : « fini » (maximum atteint), « envoi », « attente » (hors horaires) ou « limite » (date passée)
async function jour(now = new Date()) {
  const r = (await q(`SELECT COUNT(*) FILTER (WHERE envoye_le > $1::timestamptz - INTERVAL '24 hours')::int AS n,
      MIN(envoye_le) FILTER (WHERE envoye_le > $1::timestamptz - INTERVAL '24 hours') + INTERVAL '24 hours' AS suite,
      COUNT(*) FILTER (WHERE campagne=$2 AND statut IN ('envoi','envoye') AND (envoye_le AT TIME ZONE 'Europe/Paris')::date = ($1::timestamptz AT TIME ZONE 'Europe/Paris')::date)::int AS partis
    FROM campagne_envois`, [now, CAMPAGNE.id])).rows[0];
  const plein = r.n >= MAX_24H;
  const quoi = now > CAMPAGNE.pasApres ? 'limite' : plein ? 'fini' : await peutEnvoyer(now) ? 'envoi' : 'attente';
  return { quoi, n: r.n, partis: r.partis, suite: plein && r.suite < CAMPAGNE.pasApres ? r.suite : null };
}
const heureSuite = d => new Date(d).toLocaleString('fr-FR', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
function phraseJour(j) {
  if (j.quoi === 'fini') return `✅ L'envoi du jour est fini : ${j.partis} messages partis aujourd'hui.` + (j.suite ? `\nLa suite : ${heureSuite(j.suite)} environ.` : '');
  if (j.quoi === 'envoi') return `🚀 L'envoi du jour n'est pas fini : ${j.partis} messages partis aujourd'hui.`;
  if (j.quoi === 'limite') return '⏹️ La date limite est passée : plus rien ne part.';
  return `😴 Rien ne part en ce moment (envois de ${HEURE_DEBUT} h à ${HEURE_FIN} h, jamais Chabbat ni fête). ${j.partis} messages partis aujourd'hui.`;
}

// Les étapes, jour par jour : ce qui est fait, aujourd'hui, et ce qui est prévu jusqu'à la fin
async function etapes(etat, now = new Date()) {
  const cle = d => new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const nom = c => { const t = new Date(c + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); return t[0].toUpperCase() + t.slice(1); };
  const auj = cle(now), liste = [];
  const faits = (await q(`SELECT to_char(envoye_le AT TIME ZONE 'Europe/Paris', 'YYYY-MM-DD') AS c, COUNT(*)::int AS n FROM campagne_envois
    WHERE campagne=$1 AND statut IN ('envoi','envoye') AND envoye_le IS NOT NULL GROUP BY 1 ORDER BY 1`, [CAMPAGNE.id])).rows;
  for (const f of faits) if (f.c < auj) liste.push({ nom: nom(f.c), etat: 'fait', texte: `${f.n} messages partis` });
  const partis = (faits.find(f => f.c === auj) || { n: 0 }).n;
  if (etat === 'finie') { if (partis) liste.push({ nom: nom(auj), etat: 'fait', aujourdhui: true, texte: `${partis} messages partis` }); return liste; }
  let reste = (await q(`SELECT COUNT(*)::int AS n FROM campagne_envois e WHERE campagne=$1 AND statut='attente' AND NOT EXISTS (SELECT 1 FROM campagne_stop s WHERE s.phone=e.phone)`, [CAMPAGNE.id])).rows[0].n;
  const j = await jour(now), h = heureParis(now);
  const fini = j.quoi === 'fini' || j.quoi === 'limite' || !reste || h >= HEURE_FIN;
  if (etat === 'pause') liste.push({ nom: nom(auj), etat: 'pause', aujourdhui: true, texte: `En pause. ${partis} messages partis` });
  else if (fini) liste.push({ nom: nom(auj), etat: 'fait', aujourdhui: true, texte: `Tout est parti pour aujourd'hui : ${partis} messages` });
  else {
    liste.push({ nom: nom(auj), etat: 'cours', aujourdhui: true, texte: `Pas encore fini : ${partis} messages partis` });
    reste -= Math.min(reste, Math.max(0, MAX_24H - j.n));
  }
  if (etat !== 'en_cours') return liste;
  for (let d = 1; reste > 0 && d < 60; d++) {
    const midi = new Date(new Date(auj + 'T11:00:00Z').getTime() + d * 864e5);
    if (cle(midi) > cle(CAMPAGNE.pasApres)) break;
    if (await ctx.enChabbat(midi)) continue;
    const n = Math.min(MAX_24H, reste); reste -= n;
    liste.push({ nom: nom(cle(midi)), etat: 'avenir', texte: `Environ ${n} messages prévus` + (reste ? '' : ' : la fin') });
  }
  return liste;
}
const ICONES = { fait: '✅', cours: '🚀', pause: '⏸️', avenir: '⏳' };

async function pauseAvecAlerte(raison) {
  await changer('pause');
  await avertir(`⚠️ Campagne mise en pause.\n\n${raison}\n\nÉcris « campagne » pour voir où on en est.`);
}

async function tour() {
  if (enCours) return;
  enCours = true;
  try {
    let echecs = 0, videoId = null;
    if ((await statut()).statut !== 'en_cours' || !await peutEnvoyer()) return;
    // Avant de réserver qui que ce soit : sans vidéo, personne n'est touché
    try { videoId = await preparerVideo(); }
    catch (e) { await pauseAvecAlerte('Vidéo : ' + e.message); return; }
    while ((await statut()).statut === 'en_cours' && await peutEnvoyer()) {
      const n = (await q(`SELECT COUNT(*)::int AS n FROM campagne_envois WHERE envoye_le > NOW() - INTERVAL '24 hours'`)).rows[0].n;
      if (n >= MAX_24H) return;
      // Réservé AVANT l'envoi : après une coupure, on ne renvoie jamais deux fois
      const r = await q(`UPDATE campagne_envois SET statut='envoi', envoye_le=NOW() WHERE campagne=$1 AND phone = (
          SELECT phone FROM campagne_envois e WHERE campagne=$1 AND statut='attente'
            AND NOT EXISTS (SELECT 1 FROM campagne_stop s WHERE s.phone=e.phone)
          ORDER BY phone LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING phone`, [CAMPAGNE.id]);
      if (!r.rows.length) { await changer('finie'); await avertir('✅ Campagne terminée.\n\n' + await resume()); return; }
      const phone = r.rows[0].phone;
      let x;
      try { x = await envoyerModele(phone, videoId); }
      catch (e) { x = { ok: false, incertain: true, code: 0, erreur: 'réseau : ' + e.message }; }
      if (x.ok) {
        echecs = 0;
        await q(`UPDATE campagne_envois SET statut='envoye', wamid=$3 WHERE campagne=$1 AND phone=$2`, [CAMPAGNE.id, phone, x.wamid]);
      } else if (LIMITE_ATTEINTE.has(x.code)) {
        await q(`UPDATE campagne_envois SET statut='attente', envoye_le=NULL WHERE campagne=$1 AND phone=$2`, [CAMPAGNE.id, phone]);
        repriseApres = Date.now() + 60 * 60 * 1000;
        console.log('Campagne : limite Meta atteinte, reprise dans 1 h');
        return;
      } else if (x.code === 190 || x.code === 131042 || (x.code >= 132000 && x.code < 133000)) {
        await q(`UPDATE campagne_envois SET statut='attente', envoye_le=NULL WHERE campagne=$1 AND phone=$2`, [CAMPAGNE.id, phone]);
        await pauseAvecAlerte('Meta refuse le message : ' + x.erreur);
        return;
      } else {
        await q(`UPDATE campagne_envois SET statut='erreur', erreur=$3 WHERE campagne=$1 AND phone=$2`, [CAMPAGNE.id, phone, x.erreur]);
        if (++echecs >= 5) { await pauseAvecAlerte('5 échecs de suite. Dernier : ' + x.erreur); return; }
      }
      await new Promise(ok => setTimeout(ok, ctx.delai == null ? 1500 : ctx.delai));
    }
  } catch (e) { console.error('Campagne :', e.message); }
  finally { enCours = false; }
}

// ─── Avertir l'admin ──────────────────────────────────────────
const echapper = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const parEmail = texte => ctx.envoyerEmail({ subject: 'Shliah Bot — ' + texte.split('\n')[0].slice(0, 80), html: `<div style="font-family:Arial,sans-serif;font-size:16px;white-space:pre-line">${echapper(texte)}</div>` });
async function avertir(texte) {
  const r = await appelMeta({ to: ctx.adminPhone, type: 'text', text: { body: texte } }).catch(() => ({ ok: false }));
  if (!r.ok) await parEmail(texte);
  return r.wamid || null;
}

// ─── Réponses et STOP (appelé pour chaque message reçu) ───────
// Renvoie true si le message est entièrement traité ici.
async function handleMessage(message) {
  if (!ctx || !message || ctx.isAdmin(message.from)) return false;
  const phone = normaliserTel(message.from);
  const r = await q(`SELECT prenom, nom, a_repondu FROM campagne_envois WHERE campagne=$1 AND phone=$2 AND statut IN ('envoi','envoye')`, [CAMPAGNE.id, phone]);
  if (!r.rows.length) return false;
  const texte = message.type === 'text' ? message.text.body : message.type === 'reaction' ? (message.reaction && message.reaction.emoji) || '' : `[${message.type === 'audio' ? 'message vocal' : message.type}]`;
  const stop = message.type === 'text' && RE_STOP.test(texte);
  // Un répondeur automatique renvoie toujours le même texte : ne pas lui répondre en boucle
  const repete = !!texte && (await q(`SELECT 1 FROM campagne_reponses WHERE phone=$1 AND texte=$2 AND msg_id<>$3 AND created_at > NOW() - INTERVAL '1 hour' LIMIT 1`, [phone, texte.slice(0, 1500), message.id])).rows.length > 0;
  const neuf = await q('INSERT INTO campagne_reponses (msg_id, phone, texte, campagne) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING msg_id', [message.id, phone, texte.slice(0, 1500), CAMPAGNE.id]);
  if (!neuf.rows.length) return true; // déjà vu (Meta renvoie parfois deux fois)

  if (stop) {
    await q('INSERT INTO campagne_stop (phone) VALUES ($1) ON CONFLICT DO NOTHING', [phone]);
    await q('UPDATE contacts SET abonne_chabbat=FALSE, abonne_evenements=FALSE WHERE phone=$1', [phone]);
    await q('INSERT INTO sms_stop (phone) VALUES ($1) ON CONFLICT DO NOTHING', [phone]).catch(() => {});
    await ctx.sendWhatsApp(message.from, "C'est noté, vous ne recevrez plus nos messages. Beaucoup de bonnes choses 🤍");
    return true;
  }
  if (!texte) return false;
  if (repete) return true;
  const p = r.rows[0];
  if (!p.a_repondu) {
    await q('UPDATE campagne_envois SET a_repondu=TRUE WHERE campagne=$1 AND phone=$2', [CAMPAGNE.id, phone]);
    // Pour que le bot (et la page Conversations) sache à quoi la personne répond
    await q('INSERT INTO conversations (phone, question, reponse) VALUES ($1,$2,$3)', [message.from, '[Admin]', "Message de fin d'année du Beth Habad : merci pour cette belle année, et lien pour participer https://habad-s-maurice.kehila.io/une-annee-ensemble"]);
  }
  const qui = [p.prenom, p.nom].filter(Boolean).join(' ') || 'Quelqu\'un';
  const avis = `💬 ${qui} a répondu à ton message de fin d'année\n\n« ${texte.slice(0, 1500)} »\n\n${telLisible(phone)}\nhttps://wa.me/${phone}`;
  const wamid = await avertir(avis);
  await q('UPDATE campagne_reponses SET avis=$2, avis_wamid=$3 WHERE msg_id=$1', [message.id, avis, wamid]);
  // Première réponse : un simple merci, une seule fois. Ensuite, le bot répond normalement
  if (['reaction', 'interactive', 'button'].includes(message.type)) return false;
  const merci = await q(`UPDATE campagne_envois SET remercie=TRUE WHERE campagne=$1 AND phone=$2 AND NOT remercie
      AND envoye_le > NOW() - INTERVAL '7 days' AND NOT EXISTS (SELECT 1 FROM campagne_stop s WHERE s.phone=$2) RETURNING phone`, [CAMPAGNE.id, phone]);
  if (!merci.rows.length) return false;
  await ctx.sendWhatsApp(message.from, MERCI);
  await q('INSERT INTO conversations (phone, question, reponse) VALUES ($1,$2,$3)', [message.from, texte.slice(0, 1500), MERCI]);
  return true;
}

// ─── Accusés Meta : échecs signalés après coup ────────────────
async function handleStatuses(statuses) {
  if (!ctx) return;
  for (const s of statuses || []) {
    const e = (s.errors && s.errors[0]) || {};
    if (String(s.biz_opaque_callback_data || '').startsWith('campagne:') && ['delivered', 'read', 'failed'].includes(s.status)) {
      const le = new Date((Number(s.timestamp) || Date.now() / 1000) * 1000);
      await q(`INSERT INTO campagne_statuts (wamid, statut, le, erreur) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [s.id, s.status, le, s.status === 'failed' ? `${e.code || ''} ${e.title || ''}`.trim() : null]);
    }
    if (s.status !== 'failed') continue;
    // Paiement en retard chez Meta : la personne n'a rien reçu → elle reste en attente, et tout s'arrête
    if (Number(e.code) === 131042) {
      const b = await q(`UPDATE campagne_envois SET statut='attente', wamid=NULL, envoye_le=NULL WHERE wamid=$1 AND campagne=$2 AND statut IN ('envoi','envoye') RETURNING phone`, [s.id, CAMPAGNE.id]);
      if (b.rows.length) {
        const a = await q(`UPDATE campagne_etat SET statut='pause' WHERE campagne=$1 AND statut IN ('en_cours','finie') RETURNING campagne`, [CAMPAGNE.id]);
        if (a.rows.length) await avertir('⚠️ Campagne mise en pause.\n\nMeta attend un paiement. Règle-le chez Meta, puis écris « campagne » et appuie sur Lancer.');
        continue;
      }
    }
    await q(`UPDATE campagne_envois SET statut='erreur', erreur=$2 WHERE wamid=$1`, [s.id, `${e.code || ''} ${e.title || ''}`.trim()]);
    await q(`UPDATE campagne_mots SET erreur=$2 WHERE wamid=$1`, [s.id, `${e.code || ''} ${e.title || ''}`.trim()]);
    // L'avis WhatsApp n'est pas passé (fenêtre de 24 h fermée) → e-mail
    const a = await q('UPDATE campagne_reponses SET avis_wamid=NULL WHERE avis_wamid=$1 RETURNING avis', [s.id]);
    if (a.rows.length) await parEmail(a.rows[0].avis);
  }
}

// ─── Commandes de l'admin ─────────────────────────────────────
async function resume() {
  const c = (await q(`SELECT COUNT(*) FILTER (WHERE statut<>'retire')::int AS total,
      COUNT(*) FILTER (WHERE statut IN ('envoi','envoye'))::int AS envoyes,
      COUNT(*) FILTER (WHERE statut='attente')::int AS attente,
      COUNT(*) FILTER (WHERE statut='erreur')::int AS erreurs,
      COUNT(*) FILTER (WHERE a_repondu)::int AS reponses FROM campagne_envois WHERE campagne=$1`, [CAMPAGNE.id])).rows[0];
  return `Liste : ${c.total} personnes\nEnvoyés : ${c.envoyes}\nReste : ${c.attente}\nPas passés : ${c.erreurs}\nRéponses : ${c.reponses}`;
}
const NOMS = { prete: 'pas encore lancée', en_cours: 'en cours 🚀', pause: 'en pause ⏸️', finie: 'terminée ✅' };

async function montrer(from) {
  const s = await statut();
  const boutons = [{ id: 'camp_essai', title: '🧪 Essai sur moi' }];
  boutons.push(s.statut === 'en_cours' ? { id: 'camp_pause', title: '⏸️ Pause' } : { id: 'camp_lancer', title: '🚀 Lancer' });
  await ctx.sendWhatsAppButtons(from, `📢 CAMPAGNE FIN D'ANNÉE\n\nElle est ${NOMS[s.statut]}.\n\n${s.statut === 'prete' ? '' : (await etapes(s.statut)).map(e => `${ICONES[e.etat]} ${e.nom}\n${e.texte}`).join('\n') + '\n\n'}${await resume()}`, boutons);
}

async function handleText(from, text) {
  if (!ctx || !ctx.isAdmin(from) || !/^\s*campagne\s*[?.!]*\s*$/i.test(String(text || ''))) return false;
  await montrer(from);
  return true;
}

async function handleBouton(from, id) {
  if (!ctx || !ctx.isAdmin(from)) return;
  if (id === 'camp_essai') {
    const r = await preparerVideo().then(v => envoyerModele(from, v)).catch(e => ({ ok: false, erreur: e.message }));
    if (r.ok) await q('UPDATE campagne_etat SET essai_ok=TRUE, essai_modele=$2 WHERE campagne=$1', [CAMPAGNE.id, CAMPAGNE.modele]);
    else await ctx.sendWhatsApp(from, '❌ L\'essai n\'est pas passé.\n\n' + (r.code === 132001 ? 'Meta n\'a pas encore accepté le message. Réessaie plus tard.' : r.erreur));
    return;
  }
  if (id === 'camp_pause') { await changer('pause'); await ctx.sendWhatsApp(from, '⏸️ Campagne en pause. Plus rien ne part.\n\n' + await resume()); return; }
  if (id === 'camp_annuler') { await ctx.sendWhatsApp(from, 'D\'accord, rien n\'est parti.'); return; }
  if (id === 'camp_lancer' || id === 'camp_oui') {
    const s = await statut();
    const n = (await q(`SELECT COUNT(*)::int AS n FROM campagne_envois WHERE campagne=$1 AND statut='attente'`, [CAMPAGNE.id])).rows[0].n;
    if (!n) { await ctx.sendWhatsApp(from, '❌ Il n\'y a personne à qui envoyer. Envoie-moi d\'abord le fichier de la liste.'); return; }
    if (!s.essai_ok) { await ctx.sendWhatsApp(from, '❌ Fais d\'abord un essai sur toi : écris « campagne » puis « Essai sur moi ».'); return; }
    if (id === 'camp_lancer') {
      await ctx.sendWhatsAppButtons(from, `Tu confirmes ?\n\nLe message part à ${n} personnes, ${MAX_24H} par jour maximum, de ${HEURE_DEBUT} h à ${HEURE_FIN} h, à partir de dimanche 27 décembre à 11 h. Ces messages sont payants chez Meta.`,
        [{ id: 'camp_oui', title: '✅ Oui, lancer' }, { id: 'camp_annuler', title: '❌ Non' }]);
      return;
    }
    await changer('en_cours');
    await ctx.sendWhatsApp(from, '🚀 C\'est lancé. Écris « campagne » quand tu veux pour voir où on en est, ou pour arrêter.');
    tour();
  }
}

async function handleVideo(message) {
  const v = message && message.video;
  if (!ctx || !v || !ctx.isAdmin(message.from) || !/^\s*campagne\s*[.!]*\s*$/i.test(v.caption || '')) return false;
  try {
    const { buffer } = await ctx.downloadMedia(v.id);
    if (buffer.length > 16 * 1024 * 1024) { await ctx.sendWhatsApp(message.from, '❌ La vidéo est trop lourde (16 Mo maximum).'); return true; }
    await q(`INSERT INTO campagne_video (campagne, contenu) VALUES ($1,$2)
             ON CONFLICT (campagne) DO UPDATE SET contenu=EXCLUDED.contenu, media_id=NULL, media_le=NULL`, [CAMPAGNE.id, buffer]);
    await q('UPDATE campagne_etat SET essai_ok=FALSE WHERE campagne=$1', [CAMPAGNE.id]); // nouvelle vidéo → nouvel essai
    await ctx.sendWhatsApp(message.from, '✅ Vidéo reçue pour la campagne.');
    await montrer(message.from);
  } catch (e) { console.error('Campagne, vidéo :', e.message); await ctx.sendWhatsApp(message.from, '❌ Je n\'ai pas pu lire la vidéo : ' + e.message); }
  return true;
}

async function handleDocument(message) {
  const doc = message && message.document;
  if (!ctx || !doc || !ctx.isAdmin(message.from) || !/campagne.*\.(csv|txt)$/i.test(doc.filename || '')) return false;
  try {
    const { buffer } = await ctx.downloadMedia(doc.id);
    const r = await importer(buffer.toString('utf8'));
    if (!r.nb) await ctx.sendWhatsApp(message.from, '❌ Je n\'ai trouvé aucun numéro dans ce fichier.');
    else { await ctx.sendWhatsApp(message.from, `✅ Liste reçue : ${r.nb} personnes${r.ignores ? ` (${r.ignores} lignes sans bon numéro)` : ''}.`); await montrer(message.from); }
  } catch (e) { console.error('Campagne, fichier :', e.message); await ctx.sendWhatsApp(message.from, '❌ Je n\'ai pas pu lire le fichier : ' + e.message); }
  return true;
}

// Retirer quelqu'un avant l'envoi (ou le remettre). Un message déjà parti ne change jamais.
async function retirer(id, phone, retire) {
  const r = await q(`UPDATE campagne_envois SET statut=$4 WHERE campagne=$1 AND phone=$2 AND statut=$3
      AND ($4<>'attente' OR EXISTS (SELECT 1 FROM campagne_etat WHERE campagne=$1 AND statut<>'finie')) RETURNING phone`,
    [id, phone, retire ? 'attente' : 'retire', retire ? 'retire' : 'attente']);
  return r.rows.length > 0;
}

// Réponse écrite par l'admin depuis la page de suivi. « cle » : un double appui n'envoie qu'une fois.
async function repondre(id, phone, texte, cle) {
  const non = (code, error) => ({ code, error });
  const r = (await q(`SELECT MAX(created_at) > NOW() - INTERVAL '24 hours' AS ouvert, EXISTS (SELECT 1 FROM campagne_stop WHERE phone=$2) AS stop
    FROM campagne_reponses WHERE campagne=$1 AND phone=$2`, [id, phone])).rows[0];
  if (r.ouvert == null) return non(404, 'Cette personne n\'a pas répondu à la campagne.');
  if (r.stop) return non(409, 'Cette personne a demandé STOP : on ne lui écrit plus.');
  if (!r.ouvert) return non(409, 'Plus de 24 h ont passé : WhatsApp ne laisse plus le bot répondre. Écris-lui depuis ton WhatsApp.');
  const neuf = await q('INSERT INTO campagne_mots (cle, campagne, phone, texte) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING cle', [cle, id, phone, texte]);
  if (!neuf.rows.length) return { ok: true };
  let x;
  try { x = await appelMeta({ to: phone, type: 'text', text: { body: texte } }); }
  catch (e) {
    await q(`UPDATE campagne_mots SET erreur='incertain' WHERE cle=$1`, [cle]);
    return non(502, 'Meta n\'a pas confirmé. Le message est peut-être parti : regarde avant de le renvoyer.');
  }
  if (!x.ok) { await q('DELETE FROM campagne_mots WHERE cle=$1', [cle]); return non(502, 'Le message n\'est pas parti : ' + x.erreur); }
  await q('UPDATE campagne_mots SET wamid=$2 WHERE cle=$1', [cle, x.wamid]);
  // Pour que le bot sache ce que le Rav a répondu
  await q('INSERT INTO conversations (phone, question, reponse) VALUES ($1,$2,$3)', [phone, '[Admin]', texte]).catch(e => console.error('Campagne, conversation :', e.message));
  return { ok: true };
}

// Efface de la page les messages d'une personne et nos réponses. La ligne vide reste : Meta renvoie parfois
// le même message, il ne doit pas réapparaître. Si la personne réécrit, elle revient dans la liste.
async function supprimerMessages(id, phone) {
  const r = await q('UPDATE campagne_reponses SET supprime=TRUE, texte=NULL, avis=NULL WHERE campagne=$1 AND phone=$2 AND NOT COALESCE(supprime, FALSE) RETURNING msg_id', [id, phone]);
  await q('DELETE FROM campagne_mots WHERE campagne=$1 AND phone=$2', [id, phone]);
  return r.rows.length > 0;
}

// ─── Page de suivi (admin) ────────────────────────────────────
async function suivi(id) {
  const campagnes = (await q('SELECT campagne AS id, COALESCE(titre, campagne) AS titre, statut FROM campagne_etat ORDER BY creee_le DESC')).rows;
  const s = campagnes.find(c => c.id === id) || campagnes.find(c => c.id === CAMPAGNE.id);
  const { rows } = await q(`SELECT e.phone, e.prenom, e.nom, e.envoye_le,
      CASE WHEN f.wamid IS NOT NULL THEN 'erreur' ELSE e.statut END AS statut, COALESCE(f.erreur, e.erreur) AS erreur,
      COALESCE(d.le, l.le) AS recu_le, l.le AS lu_le, r.textes AS reponses, r.le AS repondu_le, st.created_at AS stop_le
    FROM campagne_envois e
    LEFT JOIN campagne_statuts d ON d.wamid=e.wamid AND d.statut='delivered'
    LEFT JOIN campagne_statuts l ON l.wamid=e.wamid AND l.statut='read'
    LEFT JOIN campagne_statuts f ON f.wamid=e.wamid AND f.statut='failed'
    LEFT JOIN (SELECT phone, ARRAY_AGG(COALESCE(texte, '') ORDER BY created_at) AS textes, MAX(created_at) AS le FROM campagne_reponses WHERE campagne=$1 AND NOT COALESCE(supprime, FALSE) GROUP BY phone) r ON r.phone=e.phone
    LEFT JOIN campagne_stop st ON st.phone=e.phone
    WHERE e.campagne=$1 ORDER BY e.prenom, e.nom, e.phone`, [s.id]);
  // Le fil : les messages de la personne et les réponses de l'admin, dans l'ordre
  const fil = {};
  for (const m of (await q(`SELECT phone, texte, created_at AS le, FALSE AS moi, NULL AS erreur FROM campagne_reponses WHERE campagne=$1 AND COALESCE(texte,'')<>'' AND NOT COALESCE(supprime, FALSE)
      UNION ALL SELECT phone, texte, le, TRUE, erreur FROM campagne_mots WHERE campagne=$1 ORDER BY le`, [s.id])).rows) (fil[m.phone] = fil[m.phone] || []).push({ texte: m.texte, le: m.le, moi: m.moi, erreur: m.erreur });
  for (const p of rows) p.fil = fil[p.phone] || [];
  const j = s.id === CAMPAGNE.id && s.statut === 'en_cours' ? await jour() : null;
  return { id: s.id, titre: s.titre, etat: s.statut, campagnes, personnes: rows, jour: j && { quoi: j.quoi, phrase: phraseJour(j) },
    etapes: s.id === CAMPAGNE.id && s.statut !== 'prete' ? await etapes(s.statut) : [] };
}

function installerPage(app, adminPassword) {
  const { timingSafeEqual } = require('node:crypto');
  const auth = (req, res, next) => {
    const a = Buffer.from(req.get('X-Admin-Password') || ''), b = Buffer.from(adminPassword || '');
    if (!b.length || a.length !== b.length || !timingSafeEqual(a, b)) return res.status(401).json({ error: 'Mot de passe incorrect' });
    next();
  };
  app.get('/admin/campagne', (_req, res) => res.sendFile(require('node:path').join(__dirname, 'campagne.admin.html')));
  app.get('/admin/campagne/data', auth, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(await suivi(String(req.query.id || ''))); }
    catch (e) { console.error('Campagne, suivi :', e.message); res.status(500).json({ error: 'Impossible de charger la campagne.' }); }
  });
  app.post('/admin/campagne/repondre', auth, async (req, res) => {
    const { id, phone, cle } = req.body || {}, texte = String((req.body || {}).texte || '').trim();
    if (typeof id !== 'string' || typeof phone !== 'string' || typeof cle !== 'string' || cle.length < 8 || cle.length > 80) return res.status(400).json({ error: 'Demande incomplète.' });
    if (!texte || texte.length > 4000) return res.status(400).json({ error: texte ? 'Le message est trop long.' : 'Écris d\'abord ton message.' });
    try {
      const r = await repondre(id, phone, texte, cle);
      if (!r.ok) return res.status(r.code).json({ error: r.error });
      res.json({ ok: true });
    } catch (e) { console.error('Campagne, répondre :', e.message); res.status(500).json({ error: 'Ça n\'a pas marché. Regarde si le message est parti avant de le renvoyer.' }); }
  });
  app.post('/admin/campagne/supprimer', auth, async (req, res) => {
    const { id, phone } = req.body || {};
    if (typeof id !== 'string' || typeof phone !== 'string') return res.status(400).json({ error: 'Demande incomplète.' });
    try { await supprimerMessages(id, phone); res.json({ ok: true }); }
    catch (e) { console.error('Campagne, supprimer :', e.message); res.status(500).json({ error: 'Ça n\'a pas marché. Réessaie.' }); }
  });
  app.post('/admin/campagne/retirer', auth, async (req, res) => {
    const { id, phone, retire } = req.body || {};
    if (typeof id !== 'string' || typeof phone !== 'string' || typeof retire !== 'boolean') return res.status(400).json({ error: 'Demande incomplète.' });
    try {
      if (!await retirer(id, phone, retire)) return res.status(409).json({ error: retire ? 'Trop tard : le message est déjà parti pour cette personne.' : 'Impossible : la campagne est terminée, ou cette personne est déjà remise.' });
      res.json({ ok: true });
    } catch (e) { console.error('Campagne, retirer :', e.message); res.status(500).json({ error: 'Ça n\'a pas marché. Réessaie.' }); }
  });
}

// Numéros à exclure des autres envois groupés WhatsApp
async function numerosStop() {
  try { return new Set((await q('SELECT phone FROM campagne_stop')).rows.map(r => r.phone)); } catch (_) { return new Set(); }
}

function init(options) {
  ctx = options;
  if (options.app) installerPage(options.app, options.adminPassword);
  const pret = ensureDB().then(() => {
    console.log('📢 Module campagne prêt');
    if (options.demarrer !== false) setInterval(tour, 5 * 60 * 1000).unref();
  }).catch(e => console.error('Tables campagne :', e.message));
  return { pret, handleMessage, handleStatuses, handleText, handleBouton, handleDocument, handleVideo, numerosStop, avertir };
}

module.exports = { init, suivi, jour, phraseJour, etapes, retirer, repondre, supprimerMessages, lireCSV, ensureDB, importer, tour, peutEnvoyer, RE_STOP, CAMPAGNE, MAX_24H };
