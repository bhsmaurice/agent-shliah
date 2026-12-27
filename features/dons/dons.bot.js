'use strict';
// ═══════════════════════════════════════════════════════════════
// DONS — les derniers dons (Keila) et les remerciements
//
//  L'admin écrit « dons »      → les 10 derniers dons, boutons Mensuels / Directs / Remercier
//  L'admin écrit « remercier » → une personne qui donne chaque mois et ne vient pas à la choule,
//                                avec un petit mot prêt et le lien vers sa conversation WhatsApp
//  Page : /admin/dons
//  Rappel : le premier dimanche du mois à partir de 11 h, s'il y a quelqu'un à remercier
//
//  • Le bot n'écrit JAMAIS aux donateurs : c'est Levi qui envoie, depuis son WhatsApp.
//  • Keila est seulement lu (droits paiements:read et abonnements:read).
//  • Qui vient à la choule : réponse donnée sur la page, sinon « Ma communauté ».
//  • Dépôt public : aucun nom, aucun numéro dans ce dossier.
// ═══════════════════════════════════════════════════════════════
const path = require('node:path');
const { client } = require('../newsletter/newsletter.kehila');
const { normaliserTel } = require('../sms/sms.core');
const { memeTexte } = require('../securite/securite');

const JOURS_ENTRE_MERCIS = 75;
const MESSAGES = [
  'Chalom {prenom}, je voulais juste te dire merci. Chaque mois tu es là pour le Beth Habad, et ça compte vraiment.\n\nQue Hachem te bénisse, toi et ta famille, avec beaucoup de Brachot.\n\nRav Levi',
  'Chalom {prenom}, une petite pensée pour toi. Grâce à ton aide chaque mois, on peut continuer les cours, les Chabbatot et les fêtes.\n\nNos Sages disent que la Tsedaka rapproche la Délivrance. Tu y participes tous les mois, merci !\n\nRav Levi',
  'Chalom {prenom}, même si on ne se voit pas souvent, tu fais partie du Beth Habad S Maurice. Merci pour ton aide chaque mois.\n\nSi tu passes par ici, viens boire un café, ça me fera plaisir. Beaucoup de Brachot !\n\nRav Levi',
];

let ctx = null;
const q = (sql, args) => ctx.pool.query(sql, args);
const propre = s => String(s || '').replace(/\s+/g, ' ').trim();
const cle = () => process.env.KEILA_DONS_KEY || process.env.KEHILA_API_KEY;

async function ensureDB() {
  await q(`CREATE TABLE IF NOT EXISTS dons_mercis (phone TEXT PRIMARY KEY, prenom TEXT, nom TEXT, vient BOOLEAN,
    ajoute BOOLEAN NOT NULL DEFAULT FALSE, dernier_merci TIMESTAMPTZ, nb INTEGER NOT NULL DEFAULT 0)`);
  await q('CREATE TABLE IF NOT EXISTS dons_rappels (mois TEXT PRIMARY KEY, le TIMESTAMPTZ DEFAULT NOW())');
}

async function keila(chemin) {
  try { return await client(cle(), ctx.fetcher)(chemin) || []; }
  catch (e) {
    if (/HTTP (401|403)/.test(e.message)) throw new Error('La clé Keila du bot n\'a pas encore le droit de lire les dons.');
    if (/absente/.test(e.message)) throw new Error('La clé Keila manque dans le bot.');
    throw new Error('Keila ne répond pas. Réessaie dans un instant.');
  }
}

// ─── Derniers dons ────────────────────────────────────────────
function lireDon(p) {
  const i = p.info || {}, f = p.facturation || {};
  const nom = propre(`${i.prenom || ''} ${i.nom || ''}`), societe = propre(f.raison);
  let motif = p.source === 'BORNE' ? 'Borne'
    : propre(p.name).replace(/^(Don pour|Abonnement pour)\s*/i, '').replace(/\s*chez B"H S Maurice\s*$/i, '').replace(/^['\s]+|['\s]+$/g, '');
  if (/^(B"H S Maurice|Dons|CB|Paiement en ligne|)$/i.test(motif)) motif = 'Don en ligne';
  if (/^Don Manuel/i.test(motif)) motif = 'Noté à la main';
  return { le: p.datetime, montant: p.amount / 100, nom: nom || societe || 'Sans nom', societe: nom ? societe : '', motif, mensuel: Boolean(p.abo) };
}
// Les inscriptions payantes (type FORM) ne sont pas des dons
async function derniersDons() {
  return (await keila('/paiements?limit=200')).filter(p => p.type !== 'FORM' && p.state === 'COMPLETED' && p.devise === 'eur').map(lireDon);
}

// ─── Ceux qui donnent chaque mois ─────────────────────────────
async function mensuels() {
  const abos = (await keila('/abonnements?active=true&limit=200')).filter(a => a.active && a.recurrentType === 'MONTH' && a.payload && a.payload.type !== 'FORM');
  const gens = new Map(), admin = normaliserTel(ctx.adminPhone);
  for (const a of abos) {
    const i = a.payload.info || {}, phone = normaliserTel(i.tel);
    if (!phone || phone === admin) continue;
    const g = gens.get(phone) || { phone, prenom: propre(i.prenom), nom: propre(i.nom), ville: propre((a.payload.facturation || {}).ville), montant: 0 };
    g.montant += a.payload.amount / 100;
    gens.set(phone, g);
  }
  const suivi = (await q('SELECT * FROM dons_mercis')).rows;
  for (const s of suivi) if (s.ajoute && !gens.has(s.phone)) gens.set(s.phone, { phone: s.phone, prenom: s.prenom || '', nom: s.nom || '', ville: '', montant: 0, ajoute: true });
  const presence = new Map((await q('SELECT phone, attendance FROM community_followup').catch(() => ({ rows: [] }))).rows.map(r => [normaliserTel(r.phone), r.attendance]));
  const parTel = new Map(suivi.map(s => [s.phone, s]));
  const res = [];
  for (const g of gens.values()) {
    const s = parTel.get(g.phone) || {}, att = presence.get(g.phone);
    if (att === 'stop') continue;
    const vient = typeof s.vient === 'boolean' ? s.vient : ['regular', 'recent'].includes(att) ? true : ['long', 'never'].includes(att) ? false : null;
    const nb = s.nb || 0, dernier = s.dernier_merci || null;
    const texte = MESSAGES[nb % MESSAGES.length].replace('Chalom {prenom}', g.prenom ? 'Chalom ' + g.prenom : 'Chalom');
    res.push({ ...g, vient, dernier, texte, aRemercier: vient === false && (!dernier || Date.now() - new Date(dernier) > JOURS_ENTRE_MERCIS * 86400000) });
  }
  return res.sort((a, b) => new Date(a.dernier || 0) - new Date(b.dernier || 0) || a.prenom.localeCompare(b.prenom, 'fr'));
}
const lienWhatsApp = g => `https://wa.me/${g.phone}?text=${encodeURIComponent(g.texte)}`;
const noterMerci = phone => q(`INSERT INTO dons_mercis (phone, dernier_merci, nb) VALUES ($1, NOW(), 1)
  ON CONFLICT (phone) DO UPDATE SET dernier_merci=NOW(), nb=dons_mercis.nb+1`, [phone]);

// ─── WhatsApp (admin seulement) ───────────────────────────────
const euros = n => n.toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + ' €';
const quand = d => new Date(d).toLocaleString('fr-FR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

async function montrerDons(from, type) {
  const dons = (await derniersDons()).filter(d => type === 'mensuel' ? d.mensuel : type === 'direct' ? !d.mensuel : true).slice(0, 10);
  const titre = type === 'mensuel' ? 'DERNIERS DONS MENSUELS' : type === 'direct' ? 'DERNIERS DONS DIRECTS' : 'DERNIERS DONS';
  const lignes = dons.map(d => `*${euros(d.montant)}* · ${d.nom.slice(0, 40)}\n${quand(d.le)} · ${d.mensuel ? 'mensuel' : 'direct'}`);
  await ctx.sendWhatsApp(from, `💛 ${titre} (Keila)\n\n${lignes.join('\n\n') || 'Aucun don.'}`);
  await ctx.sendWhatsAppButtons(from, 'Tu veux voir quoi ?', [{ id: 'don_mensuel', title: '🔁 Mensuels' }, { id: 'don_direct', title: '👋 Directs' }, { id: 'don_merci', title: '🙏 Remercier' }]);
}

async function proposerMerci(from, sauf) {
  const tous = await mensuels();
  const g = tous.find(x => x.aRemercier && x.phone !== sauf) || tous.find(x => x.aRemercier);
  if (!g) {
    const inconnus = tous.filter(x => x.vient === null).length;
    await ctx.sendWhatsApp(from, (inconnus ? `Dis-moi d'abord qui vient à la choule : il reste ${inconnus} personnes à classer.` : 'Tout le monde a été remercié. ✅') + `\n\n${ctx.publicBaseUrl}/admin/dons#remercier`);
    return;
  }
  await ctx.sendWhatsApp(from, `🙏 *${propre(g.prenom + ' ' + g.nom)}*${g.montant ? ` donne ${euros(g.montant)} par mois` : ' donne chaque mois'}.\n\nAppuie sur le lien : le mot est déjà écrit, tu peux le changer avant d'envoyer.\n\n${lienWhatsApp(g)}`);
  await ctx.sendWhatsAppButtons(from, 'Et ensuite ?', [{ id: 'don_fait_' + g.phone, title: '✅ C\'est envoyé' }, { id: 'don_autre_' + g.phone, title: '➡️ Un autre' }]);
}

const essayer = async (from, action) => { try { await action(); } catch (e) { console.error('Dons :', e.message); await ctx.sendWhatsApp(from, '❌ ' + e.message); } };

async function handleText(from, text) {
  const m = /^\s*(dons|remercier)\s*[?.!]*\s*$/i.exec(String(text || ''));
  if (!ctx || !m || !ctx.isAdmin(from)) return false;
  await essayer(from, () => m[1].toLowerCase() === 'dons' ? montrerDons(from) : proposerMerci(from));
  return true;
}
async function handleBouton(from, id) {
  if (!ctx || !ctx.isAdmin(from)) return;
  await essayer(from, async () => {
    if (id === 'don_mensuel' || id === 'don_direct') return montrerDons(from, id.slice(4));
    if (id === 'don_merci') return proposerMerci(from);
    const m = /^don_(fait|autre)_(\d{8,15})$/.exec(id);
    if (!m) return;
    if (m[1] === 'fait') { await noterMerci(m[2]); await ctx.sendWhatsApp(from, '✅ C\'est noté. Écris « remercier » pour une autre personne.'); return; }
    await proposerMerci(from, m[2]);
  });
}

// ─── Rappel du premier dimanche du mois ───────────────────────
async function rappel(now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now).map(x => [x.type, x.value]));
  if (p.weekday !== 'Sun' || Number(p.day) > 7 || Number(p.hour) < 11 || Number(p.hour) > 19) return false;
  const mois = `${p.year}-${p.month}`;
  if ((await q('SELECT 1 FROM dons_rappels WHERE mois=$1', [mois])).rows.length || await ctx.enChabbat(now)) return false;
  const n = (await mensuels()).filter(x => x.aRemercier).length;
  if (!(await q('INSERT INTO dons_rappels (mois) VALUES ($1) ON CONFLICT DO NOTHING RETURNING mois', [mois])).rows.length || !n) return false;
  await ctx.prevenir(ctx.adminPhone, `🙏 ${n} ${n > 1 ? 'personnes donnent' : 'personne donne'} chaque mois et ${n > 1 ? 'ne viennent' : 'ne vient'} pas à la choule.\n\nUn petit merci ? Écris-moi « remercier », ou ouvre la page :\n${ctx.publicBaseUrl}/admin/dons#remercier`, '🙏 Des personnes à remercier — Shliah Bot');
  return true;
}

// ─── Page /admin/dons ─────────────────────────────────────────
function installerPage(app, adminPassword) {
  const garde = fn => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!adminPassword || !memeTexte(req.get('X-Admin-Password') || '', adminPassword)) return res.status(401).json({ error: 'Mot de passe incorrect.' });
    try { res.json(await fn(req)); }
    catch (e) { console.error('Dons, page :', e.message); res.status(e.saisie ? 400 : 502).json({ error: e.message }); }
  };
  const tel = v => { const p = normaliserTel(v); if (!p) throw Object.assign(new Error('Vérifie le numéro de téléphone.'), { saisie: true }); return p; };
  app.get('/admin/dons', (_req, res) => res.sendFile(path.join(__dirname, 'dons.admin.html')));
  app.get('/admin/dons/derniers', garde(async () => ({ dons: await derniersDons() })));
  app.get('/admin/dons/mensuels', garde(async () => ({ gens: await mensuels() })));
  app.post('/admin/dons/vient', garde(async req => {
    if (![true, false].includes(req.body.vient)) throw Object.assign(new Error('Réponse manquante.'), { saisie: true });
    await q('INSERT INTO dons_mercis (phone, vient) VALUES ($1,$2) ON CONFLICT (phone) DO UPDATE SET vient=EXCLUDED.vient', [tel(req.body.phone), req.body.vient]);
    return { ok: true };
  }));
  app.post('/admin/dons/fait', garde(async req => { await noterMerci(tel(req.body.phone)); return { ok: true }; }));
  app.post('/admin/dons/ajouter', garde(async req => {
    await q(`INSERT INTO dons_mercis (phone, prenom, nom, vient, ajoute) VALUES ($1,$2,$3,FALSE,TRUE)
      ON CONFLICT (phone) DO UPDATE SET prenom=EXCLUDED.prenom, nom=EXCLUDED.nom, vient=FALSE, ajoute=TRUE`, [tel(req.body.phone), propre(req.body.prenom).slice(0, 100), propre(req.body.nom).slice(0, 100)]);
    return { ok: true };
  }));
}

function init(options) {
  ctx = options;
  if (options.app) installerPage(options.app, options.adminPassword);
  const pret = ensureDB().then(() => {
    if (options.demarrer !== false) setInterval(() => rappel().catch(e => console.error('Dons, rappel :', e.message)), 20 * 60 * 1000).unref();
  }).catch(e => console.error('Tables dons :', e.message));
  return { pret, handleText, handleBouton };
}
module.exports = { init, lireDon, mensuels, rappel, MESSAGES };
