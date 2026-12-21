'use strict';
// ═══════════════════════════════════════════════════════════════
// POINTAGE — horaires, planning, pointage et tâches de ménage
//
// WhatsApp (employée enregistrée dans la page admin) :
//   « Arrivée » / « Départ »            → enregistre l'heure
//   « Pointer synagogue » (QR code)     → arrivée si rien d'ouvert, sinon départ
//   « fait 1 3 » ou « fait tout »        → coche les tâches du jour
//   « tâches » / « planning » / « heures » → consulter
// Admin (Levi) : « heures » → total du mois de chaque employée.
// Page admin : /pointage-admin (planning, pointages, tâches, QR codes, export CSV).
// ═══════════════════════════════════════════════════════════════

const BOT_WA = process.env.BOT_WHATSAPP_NUMBER || '33743564227';
const LIEU_DEFAUT = 'Beth Habad';
const CLAUDE = 'Chez Claude';
// Planning type à 35 h (1 = lundi … 7 = dimanche)
const PLANNING_TYPE = [
  [1, LIEU_DEFAUT, '11:00', '16:30'], [2, CLAUDE, '08:30', '13:00'], [3, LIEU_DEFAUT, '11:00', '17:00'], [4, LIEU_DEFAUT, '11:00', '17:00'],
  [5, CLAUDE, '08:30', '12:30'], [5, LIEU_DEFAUT, '13:30', '16:00'], [6, LIEU_DEFAUT, '10:30', '17:00'],
];
const TACHES_GRAND_LOCAL = ['Clean the kitchen', 'Clean the walls', 'Put toilet paper in the toilets', 'Buy water', 'Clean the upstairs office', 'Clean the downstairs office', 'Clean the windows', 'Clean the entrance'];
let ctx = null;
// Traduit une tâche écrite en français en anglais simple (si la clé existe) ; sinon garde le texte tel quel
async function enAnglais(texte) {
  if (!ctx || !ctx.anthropicKey || /^[\x00-\x7F]*$/.test(texte) && !/[éèàùçêôî]|\b(le|la|les|des|dans|tous|toutes|chaque|vérifier|nettoyer|acheter)\b/i.test(texte)) return texte;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': ctx.anthropicKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-4-5-20251001', max_tokens: 120, messages: [{ role: 'user', content: 'Translate this cleaning task into very simple English for a cleaner. Reply with only the translation, short, no quotes:\n' + texte }] }) });
    const j = await r.json(), t = j && j.content && j.content[0] && String(j.content[0].text || '').trim();
    return t && t.length < 200 ? t : texte;
  } catch (e) { return texte; }
}

// ─── Dates (heure de Paris) ───────────────────────────────────
const pad = n => String(n).padStart(2, '0');
function paris(d) { return new Date((d || new Date()).toLocaleString('en-US', { timeZone: 'Europe/Paris' })); }
function jourIso(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function aujourdhui() { return jourIso(paris()); }
function jourSemaine(iso) { const [y, m, d] = iso.split('-').map(Number); return ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7) + 1; } // 1 = lundi … 7 = dimanche
const JOURS = ['', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
function minutesEntre(a, b) { return Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000)); }
function duree(min) { return `${Math.floor(min / 60)}h${pad(min % 60)}`; }
function heureParis(ts) { const p = paris(new Date(ts)); return `${pad(p.getHours())}h${pad(p.getMinutes())}`; }
function minHHMM(s) { const m = /^(\d{1,2}):(\d{2})$/.exec(s || ''); return m ? (+m[1]) * 60 + (+m[2]) : 0; }
function sansAccents(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(); }
function tel9(t) { return String(t || '').replace(/\D/g, '').slice(-9); }

// ─── Comprendre le message de l'employée ─────────────────────
function lieuDepuisTexte(reste) {
  const r = sansAccents(reste);
  if (!r) return null;
  if (/synagogue|shoul|beth|habad|local/.test(r)) return LIEU_DEFAUT;
  if (/claude/.test(r)) return CLAUDE;
  return null;
}
function parseCommande(texte) {
  const t = sansAccents(texte).replace(/[’‘`]/g, "'").replace(/[!.?]+$/g, '');
  const brut = texte.trim(), reste = m => brut.slice(Math.max(0, brut.length - m[m.length - 1].length));
  let m;
  if ((m = /^(pointer|pointage)\b\s*(.*)$/.exec(t))) return { cmd: 'pointer', lieu: lieuDepuisTexte(reste(m)) };
  if ((m = /^(arrivee|j'?arrive|arrive|je suis arrivee|debut|start|i'?m here|im here|i am here|here|i'?m coming|im coming|i am coming|coming|i came|i have come|i'?ve come|i'?m arriving|arriving|i'?m at work|i'?m at beth habad|i'?m at the synagogue|i'?m arrived|i'?ve arrived|i arrived|arrived|i start|good morning)\b\s*(.*)$/.exec(t))) return { cmd: 'arrivee', lieu: lieuDepuisTexte(reste(m)) };
  if ((m = /^(i left|i'?ve left|i have left|i went|i finished|left|je suis partie?|je suis parti|parti|partie)\s*(?:at|a|vers|around)?\s*(\d{1,2})(?:[:h.](\d{2}))?\s*(am|pm)?\b/.exec(t))) {
    let h = +m[2], mn = +(m[3] || 0); if (h > 23 || mn > 59) return { cmd: 'depart', lieu: null };
    if (m[4] === 'pm' && h < 12) h += 12; else if (m[4] === 'am' && h === 12) h = 0; else if (!m[4] && h >= 1 && h <= 7) h += 12;
    return { cmd: 'depart', lieu: null, heure: `${pad(h)}:${pad(mn)}` };
  }
  if ((m = /^(depart|je pars|part|fin|je suis partie|stop|i'?m going|im going|i am going|i go|going|i'?m leaving|im leaving|i am leaving|i leave|leaving|leave|bye|goodbye|finish|finished|i'?m done|im done|i am done|end)\b\s*(.*)$/.exec(t))) return { cmd: 'depart', lieu: null };
  if ((m = /^(fait|faite|faits|ok|termine|terminee|finis|done)\b\s*(.*)$/.exec(t))) {
    if (/\b(tout|tous|toutes|all|everything)\b/.test(m[2])) return { cmd: 'fait', tout: true, numeros: [] };
    const nums = (m[2].match(/\d+/g) || []).map(Number);
    return nums.length ? { cmd: 'fait', numeros: nums } : null;
  }
  if (/^(taches?|menage|programme|a faire|tasks?|to ?do|what to do)$/.test(t)) return { cmd: 'taches' };
  if (/^(planning|horaires?|semaine|schedule|my schedule|timetable)$/.test(t)) return { cmd: 'planning' };
  if (/^(heures|mes heures|total|hours|my hours)$/.test(t)) return { cmd: 'heures' };
  if (/^(aide|help|menu|bonjour|salut|hello|hi|hey|\?)$/.test(t)) return { cmd: 'aide' };
  return null;
}

// ─── Base de données ──────────────────────────────────────────
async function creerTables() {
  const q = s => ctx.pool.query(s);
  await q(`CREATE TABLE IF NOT EXISTS pointage_employes (id SERIAL PRIMARY KEY, nom TEXT NOT NULL, telephone TEXT NOT NULL UNIQUE, actif BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await q(`ALTER TABLE pointage_employes ADD COLUMN IF NOT EXISTS langue TEXT DEFAULT 'en'`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_planning (id SERIAL PRIMARY KEY, employe_id INT NOT NULL, jour INT NOT NULL, lieu TEXT NOT NULL, debut TEXT NOT NULL, fin TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_taches (id SERIAL PRIMARY KEY, employe_id INT NOT NULL, jour INT, lieu TEXT, libelle TEXT NOT NULL, actif BOOLEAN DEFAULT true)`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_pointages (id SERIAL PRIMARY KEY, employe_id INT NOT NULL, jour DATE NOT NULL, lieu TEXT, arrivee TIMESTAMPTZ NOT NULL, depart TIMESTAMPTZ, source TEXT DEFAULT 'whatsapp')`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_modeles (id SERIAL PRIMARY KEY, fr TEXT NOT NULL, en TEXT NOT NULL, emoji TEXT, actif BOOLEAN DEFAULT true, created_at TIMESTAMPTZ DEFAULT NOW())`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_rappels (employe_id INT NOT NULL, jour DATE NOT NULL, cle TEXT NOT NULL, PRIMARY KEY (employe_id, jour, cle))`);
  await q(`CREATE TABLE IF NOT EXISTS pointage_taches_faites (employe_id INT NOT NULL, jour DATE NOT NULL, tache_id INT NOT NULL, fait_le TIMESTAMPTZ DEFAULT NOW(), PRIMARY KEY (employe_id, jour, tache_id))`);
}
async function employeParTel(from) {
  const r = await ctx.pool.query('SELECT * FROM pointage_employes WHERE actif=true');
  return r.rows.find(e => tel9(e.telephone) === tel9(from) && tel9(from).length === 9) || null;
}
const L = emp => (emp && emp.langue === 'fr' ? 'fr' : 'en');
const JOURS_EN = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
function heureL(ts, l) { const p = paris(new Date(ts)); return l === 'fr' ? `${pad(p.getHours())}h${pad(p.getMinutes())}` : `${p.getHours() % 12 || 12}:${pad(p.getMinutes())} ${p.getHours() < 12 ? 'AM' : 'PM'}`; }
function dureeL(min, l) { return l === 'fr' ? duree(min) : `${Math.floor(min / 60)}h ${pad(min % 60)}min`; }
function texteTaches(liste, l) {
  if (!liste.length) return l === 'fr' ? 'Aucune tâche prévue aujourd\'hui.' : 'No tasks today.';
  return liste.map(t => `${t.fait ? '✅' : '▫️'} ${t.n}. ${t.libelle}${t.lieu ? ' (' + t.lieu + ')' : ''}`).join('\n');
}
async function tachesDuJour(emp, iso) {
  const j = jourSemaine(iso);
  const r = await ctx.pool.query(`SELECT * FROM pointage_taches WHERE employe_id=$1 AND actif=true AND (jour IS NULL OR jour=$2) ORDER BY id`, [emp.id, j]);
  const faites = await ctx.pool.query('SELECT tache_id FROM pointage_taches_faites WHERE employe_id=$1 AND jour=$2', [emp.id, iso]);
  const set = new Set(faites.rows.map(x => x.tache_id));
  return r.rows.map((t, i) => ({ ...t, n: i + 1, fait: set.has(t.id) }));
}
async function ouvert(emp) {
  const r = await ctx.pool.query(`SELECT * FROM pointage_pointages WHERE employe_id=$1 AND depart IS NULL AND arrivee > NOW() - INTERVAL '20 hours' ORDER BY arrivee DESC LIMIT 1`, [emp.id]);
  return r.rows[0] || null;
}
async function minutesDuJour(emp, iso) {
  const r = await ctx.pool.query('SELECT arrivee, depart FROM pointage_pointages WHERE employe_id=$1 AND jour=$2 AND depart IS NOT NULL', [emp.id, iso]);
  return r.rows.reduce((s, x) => s + minutesEntre(x.arrivee, x.depart), 0);
}
async function minutesDuMois(emp, mois) {
  const r = await ctx.pool.query(`SELECT arrivee, depart FROM pointage_pointages WHERE employe_id=$1 AND to_char(jour,'YYYY-MM')=$2 AND depart IS NOT NULL`, [emp.id, mois]);
  return r.rows.reduce((s, x) => s + minutesEntre(x.arrivee, x.depart), 0);
}

// ─── Actions (réponses en anglais simple ou en français selon l'employée) ───
async function arrivee(emp, lieuDemande) {
  const l = L(emp), deja = await ouvert(emp);
  if (deja) return l === 'fr' ? `Tu as déjà pointé ton arrivée à ${heureL(deja.arrivee, l)}. Écris « Départ » quand tu pars.` : `You already checked in at ${heureL(deja.arrivee, l)}. Write "I'm going" when you leave.`;
  const iso = aujourdhui();
  let lieu = lieuDemande;
  if (!lieu) {
    const p = await ctx.pool.query('SELECT lieu FROM pointage_planning WHERE employe_id=$1 AND jour=$2 ORDER BY debut LIMIT 1', [emp.id, jourSemaine(iso)]);
    lieu = p.rows[0] ? p.rows[0].lieu : LIEU_DEFAUT;
  }
  await ctx.pool.query('INSERT INTO pointage_pointages (employe_id, jour, lieu, arrivee) VALUES ($1,$2,$3,NOW())', [emp.id, iso, lieu]);
  const taches = await tachesDuJour(emp, iso);
  return l === 'fr'
    ? `✅ Arrivée enregistrée à ${heureL(new Date(), l)}.\n\n*Tâches du jour :*\n${texteTaches(taches, l)}\n\nQuand c'est fini : « fait 1 2 » ou « fait tout ». En partant : « Départ ».`
    : `✅ Welcome ${emp.nom}! Checked in at ${heureL(new Date(), l)}.\n\n*Your tasks today:*\n${texteTaches(taches, l)}\n\nWhen a task is finished, write: done 1 2 (or: done all).\nWhen you leave, write: I'm going.`;
}
async function depart(emp, heure) {
  const l = L(emp), p = await ouvert(emp);
  if (!p) return l === 'fr' ? 'Je n\'ai pas ton arrivée. Écris « Arrivée » d\'abord (ou dis-le à Levi).' : 'I don\'t see your check-in. Write "I\'m here" first (or tell Levi).';
  const iso = aujourdhui();
  let quand = new Date();
  if (heure) {
    const r = await ctx.pool.query(`SELECT ((($1::text) || ' ' || $2::text)::timestamp AT TIME ZONE 'Europe/Paris') AS t`, [iso, heure]);
    const t = new Date(r.rows[0].t);
    if (t > p.arrivee && t <= new Date(Date.now() + 120000)) quand = t;
    else return l === 'fr' ? `Je ne peux pas mettre ${heure.replace(':', 'h')} comme départ (avant ton arrivée ou pas encore l'heure). Écris « Départ » pour partir maintenant.` : `I can't use ${heure} as your leaving time (before you arrived, or not yet). Write "I'm going" to leave now.`;
  }
  await ctx.pool.query('UPDATE pointage_pointages SET depart=$2 WHERE id=$1', [p.id, quand]);
  const dMin = minutesEntre(p.arrivee, quand), total = await minutesDuJour(emp, iso);
  const toutes = await tachesDuJour(emp, iso), reste = toutes.filter(t => !t.fait), nbFaites = toutes.length - reste.length;
  const resume = toutes.length ? (l === 'fr' ? `\n✅ Tâches faites : ${nbFaites} sur ${toutes.length}` : `\n✅ Tasks done: ${nbFaites} of ${toutes.length}`) : '';
  let msg = l === 'fr'
    ? `👋 Merci ${emp.nom} ! Départ enregistré à ${heureL(quand, l)}.\n\n⏱ *Aujourd'hui :* arrivé à ${heureL(p.arrivee, l)}, parti à ${heureL(quand, l)}\n*Total : ${dureeL(total, l)}*${resume}`
    : `👋 Thank you ${emp.nom}! Checked out at ${heureL(quand, l)}.\n\n⏱ *Today:* arrived ${heureL(p.arrivee, l)}, left ${heureL(quand, l)}\n*Total: ${dureeL(total, l)}*${resume}`;
  if (reste.length) msg += l === 'fr' ? `\n\n⚠️ Pas encore cochées :\n${reste.map(t => `▫️ ${t.n}. ${t.libelle}`).join('\n')}\n(« fait ${reste.map(t => t.n).join(' ')} » si c'est fait)` : `\n\n⚠️ Not marked yet:\n${reste.map(t => `▫️ ${t.n}. ${t.libelle}`).join('\n')}\n(If they are done, write: done ${reste.map(t => t.n).join(' ')})`;
  return msg + (l === 'fr' ? '\n\nMerci et à bientôt !' : '\n\nThank you! See you soon 🙏');
}
async function cocher(emp, cmd) {
  const l = L(emp), iso = aujourdhui(), liste = await tachesDuJour(emp, iso);
  if (!liste.length) return l === 'fr' ? 'Aucune tâche prévue aujourd\'hui.' : 'No tasks today.';
  const cibles = cmd.tout ? liste : liste.filter(t => cmd.numeros.includes(t.n));
  if (!cibles.length) return `${l === 'fr' ? 'Je ne trouve pas ce numéro.' : 'I can\'t find this number.'}\n\n${texteTaches(liste, l)}`;
  for (const t of cibles) await ctx.pool.query('INSERT INTO pointage_taches_faites (employe_id, jour, tache_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [emp.id, iso, t.id]);
  const maj = await tachesDuJour(emp, iso), reste = maj.filter(t => !t.fait).length;
  const fin = l === 'fr' ? (reste ? `Il reste ${reste} tâche${reste > 1 ? 's' : ''}.` : '🎉 Tout est fait !') : (reste ? `${reste} task${reste > 1 ? 's' : ''} left.` : '🎉 All done, thank you!');
  return `👍 ${l === 'fr' ? 'Noté.' : 'Noted.'}\n\n${texteTaches(maj, l)}\n\n${fin}`;
}
async function planningTexte(emp) {
  const l = L(emp), r = await ctx.pool.query('SELECT * FROM pointage_planning WHERE employe_id=$1 ORDER BY jour, debut', [emp.id]);
  if (!r.rows.length) return l === 'fr' ? 'Le planning n\'est pas encore rempli. Demande à Levi.' : 'Your schedule is not ready yet. Ask Levi.';
  const lieu = x => (l === 'fr' ? x.lieu : x.lieu === CLAUDE ? "Claude's place" : x.lieu);
  return (l === 'fr' ? '*Ton planning :*\n' : '*Your schedule:*\n') + r.rows.map(x => `• ${(l === 'fr' ? JOURS : JOURS_EN)[x.jour]} ${x.debut}–${x.fin} (${lieu(x)})`).join('\n');
}
const AIDE = {
  fr: '*Pointage*\n• « Arrivée » — quand tu arrives\n• « Départ » — quand tu pars\n• « tâches » — la liste du jour\n• « fait 1 3 » ou « fait tout » — cocher\n• « planning » — tes horaires\n• « heures » — ton total du mois',
  en: '*Simple commands*\n• I\'m here — when you arrive\n• I\'m going — when you leave\n• tasks — today\'s list\n• done 1 3 — mark tasks finished (or: done all)\n• schedule — your hours\n• hours — your total this month',
};

// ─── Entrée WhatsApp ──────────────────────────────────────────
async function handleText(from, texte) {
  try {
    const emp = await employeParTel(from);
    if (!emp) {
      // Levi : « heures » → totaux du mois
      if (ctx.isAdmin(from) && /^heures( m[ée]nage)?$/i.test(String(texte).trim())) {
        const mois = aujourdhui().slice(0, 7), r = await ctx.pool.query('SELECT * FROM pointage_employes WHERE actif=true ORDER BY nom');
        if (!r.rows.length) return await ctx.sendWhatsApp(from, 'Aucune employée enregistrée dans la page Pointage.'), true;
        const lignes = [];
        for (const e of r.rows) lignes.push(`• ${e.nom} : ${duree(await minutesDuMois(e, mois))}`);
        await ctx.sendWhatsApp(from, `🕒 *Heures ${mois}*\n${lignes.join('\n')}`);
        return true;
      }
      return false;
    }
    const l = L(emp), c = parseCommande(texte);
    let rep;
    if (!c || c.cmd === 'aide') rep = `${l === 'fr' ? 'Bonjour' : 'Hello'} ${emp.nom}!\n\n${AIDE[l]}`;
    else if (c.cmd === 'arrivee') rep = await arrivee(emp, c.lieu);
    else if (c.cmd === 'depart') rep = await depart(emp, c.heure);
    else if (c.cmd === 'pointer') rep = (await ouvert(emp)) ? await depart(emp) : await arrivee(emp, c.lieu);
    else if (c.cmd === 'fait') rep = await cocher(emp, c);
    else if (c.cmd === 'taches') rep = (l === 'fr' ? '*Tâches du jour :*\n' : '*Your tasks today:*\n') + texteTaches(await tachesDuJour(emp, aujourdhui()), l);
    else if (c.cmd === 'planning') rep = await planningTexte(emp);
    else if (c.cmd === 'heures') rep = l === 'fr' ? `🕒 Ce mois-ci : *${duree(await minutesDuMois(emp, aujourdhui().slice(0, 7)))}* pointées.` : `🕒 This month: *${dureeL(await minutesDuMois(emp, aujourdhui().slice(0, 7)), 'en')}*.`;
    await ctx.sendWhatsApp(from, rep);
    return true;
  } catch (e) {
    console.error('Pointage :', e.message);
    return false;
  }
}

// ─── Page admin (routes JSON + page HTML) ─────────────────────
function routes() {
  const app = ctx.app, pool = ctx.pool, path = require('node:path');
  const okPw = req => (req.query && req.query.password === ctx.adminPassword) || (req.body && req.body.password === ctx.adminPassword);
  const garde = fn => async (req, res) => {
    if (!okPw(req)) return res.status(401).json({ ok: false, message: 'Mot de passe incorrect' });
    try { await fn(req, res); } catch (e) { res.json({ ok: false, message: e.message }); }
  };
  const hhmm = s => (/^\d{1,2}:\d{2}$/.test(s || '') ? s.padStart(5, '0') : null);
  const horodate = (jour, h) => pool.query(`SELECT (($1::date + $2::time) AT TIME ZONE 'Europe/Paris') AS t`, [jour, h]).then(r => r.rows[0].t);

  app.get('/pointage-admin', (req, res) => res.sendFile(path.join(__dirname, 'pointage.admin.html')));

  app.get('/admin/pointage/data', garde(async (req, res) => {
    const mois = /^\d{4}-\d{2}$/.test(req.query.mois || '') ? req.query.mois : aujourdhui().slice(0, 7);
    const faitesR = await pool.query('SELECT employe_id, tache_id FROM pointage_taches_faites WHERE jour=$1', [aujourdhui()]);
    const modeles = (await pool.query('SELECT id, fr, en, emoji FROM pointage_modeles WHERE actif=true ORDER BY id')).rows;
    const [emps, plan, taches, pts] = await Promise.all([
      pool.query('SELECT * FROM pointage_employes ORDER BY actif DESC, nom'),
      pool.query('SELECT * FROM pointage_planning ORDER BY employe_id, jour, debut'),
      pool.query('SELECT * FROM pointage_taches WHERE actif=true ORDER BY employe_id, jour NULLS FIRST, id'),
      pool.query(`SELECT id, employe_id, to_char(jour,'YYYY-MM-DD') AS jour, lieu, to_char(arrivee AT TIME ZONE 'Europe/Paris','HH24:MI') AS arrivee,
        to_char(depart AT TIME ZONE 'Europe/Paris','HH24:MI') AS depart, source,
        CASE WHEN depart IS NULL THEN NULL ELSE ROUND(EXTRACT(EPOCH FROM (depart-arrivee))/60)::int END AS minutes
        FROM pointage_pointages WHERE to_char(jour,'YYYY-MM')=$1 ORDER BY jour DESC, arrivee DESC`, [mois]),
    ]);
    // Heures prévues du mois = planning hebdomadaire × jours du mois
    const [y, m] = mois.split('-').map(Number), nbJours = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const prevu = {};
    for (const p of plan.rows) {
      let n = 0;
      for (let d = 1; d <= nbJours; d++) if (jourSemaine(`${mois}-${pad(d)}`) === p.jour) n++;
      prevu[p.employe_id] = (prevu[p.employe_id] || 0) + n * Math.max(0, minHHMM(p.fin) - minHHMM(p.debut));
    }
    res.json({ ok: true, mois, aujourdhui: aujourdhui(), bot: BOT_WA, employes: emps.rows, planning: plan.rows, taches: taches.rows, pointages: pts.rows, prevu_minutes: prevu, faites: faitesR.rows, modeles });
  }));
  app.post('/admin/pointage/employe', garde(async (req, res) => {
    const b = req.body || {}, nom = String(b.nom || '').trim().slice(0, 80), tel = String(b.telephone || '').replace(/\D/g, '');
    if (!nom || tel.length < 9) return res.json({ ok: false, message: 'Nom et téléphone (ex. 33612345678) obligatoires' });
    const num = tel.length === 10 && tel[0] === '0' ? '33' + tel.slice(1) : tel;
    const langue = b.langue === 'fr' ? 'fr' : 'en';
    let id = b.id;
    if (b.id) await pool.query('UPDATE pointage_employes SET nom=$2, telephone=$3, actif=$4, langue=$5 WHERE id=$1', [b.id, nom, num, b.actif !== false, langue]);
    else id = (await pool.query('INSERT INTO pointage_employes (nom, telephone, langue) VALUES ($1,$2,$3) ON CONFLICT (telephone) DO UPDATE SET nom=$1, actif=true, langue=$3 RETURNING id', [nom, num, langue])).rows[0].id;
    res.json({ ok: true, id });
  }));
  app.post('/admin/pointage/planning', garde(async (req, res) => {
    const b = req.body || {}, d = hhmm(b.debut), f = hhmm(b.fin), j = +b.jour;
    if (!b.employe_id || !(j >= 1 && j <= 7) || !d || !f || minHHMM(f) <= minHHMM(d)) return res.json({ ok: false, message: 'Jour, début et fin (fin après début) obligatoires' });
    await pool.query('INSERT INTO pointage_planning (employe_id, jour, lieu, debut, fin) VALUES ($1,$2,$3,$4,$5)', [b.employe_id, j, String(b.lieu || LIEU_DEFAUT).slice(0, 60), d, f]);
    res.json({ ok: true });
  }));
  // Planning type 35 h : remplace le planning de l'employé
  app.post('/admin/pointage/planning-type', garde(async (req, res) => {
    if (!req.body.employe_id) return res.json({ ok: false, message: 'Choisis un employé' });
    await pool.query('DELETE FROM pointage_planning WHERE employe_id=$1', [req.body.employe_id]);
    for (const [j, lieu, d, f] of PLANNING_TYPE) await pool.query('INSERT INTO pointage_planning (employe_id, jour, lieu, debut, fin) VALUES ($1,$2,$3,$4,$5)', [req.body.employe_id, j, lieu, d, f]);
    res.json({ ok: true });
  }));
  app.post('/admin/pointage/planning/:id/supprimer', garde(async (req, res) => { await pool.query('DELETE FROM pointage_planning WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));
  app.post('/admin/pointage/tache', garde(async (req, res) => {
    const b = req.body || {}, libelle = String(b.libelle || '').trim().slice(0, 200);
    if (!b.employe_id || !libelle) return res.json({ ok: false, message: 'Employée et tâche obligatoires' });
    const j = +b.jour >= 1 && +b.jour <= 7 ? +b.jour : null;
    const emp = (await pool.query('SELECT langue FROM pointage_employes WHERE id=$1', [b.employe_id])).rows[0];
    const texteFinal = emp && emp.langue === 'fr' ? libelle : await enAnglais(libelle);
    await pool.query('INSERT INTO pointage_taches (employe_id, jour, lieu, libelle) VALUES ($1,$2,$3,$4)', [b.employe_id, j, b.lieu ? String(b.lieu).slice(0, 60) : null, texteFinal]);
    res.json({ ok: true });
  }));
  // Liste toute prête pour le grand local (en anglais simple)
  app.post('/admin/pointage/taches-grand-local', garde(async (req, res) => {
    if (!req.body.employe_id) return res.json({ ok: false, message: 'Choisis une employée' });
    for (const t of TACHES_GRAND_LOCAL) await pool.query('INSERT INTO pointage_taches (employe_id, jour, lieu, libelle) SELECT $1, NULL, NULL, $2 WHERE NOT EXISTS (SELECT 1 FROM pointage_taches WHERE employe_id=$1 AND libelle=$2 AND actif=true)', [req.body.employe_id, t]);
    res.json({ ok: true });
  }));
  // Cases rapides créées par Levi (texte en français, traduit en anglais)
  app.post('/admin/pointage/rappel', garde(async (req, res) => {
    const ok = await envoyerRappel();
    res.json({ ok: true, message: ok ? 'Message envoyé sur ton WhatsApp ✓' : 'Rien à envoyer aujourd\'hui (personne au planning)' });
  }));
  app.post('/admin/pointage/modele', garde(async (req, res) => {
    const b = req.body || {}, fr = String(b.fr || '').trim().slice(0, 120);
    if (!fr) return res.json({ ok: false, message: 'Écris la tâche' });
    const en = await enAnglais(fr);
    await pool.query('INSERT INTO pointage_modeles (fr, en, emoji) VALUES ($1,$2,$3)', [fr, en, String(b.emoji || '⭐').slice(0, 8)]);
    res.json({ ok: true });
  }));
  app.post('/admin/pointage/modele/:id/supprimer', garde(async (req, res) => { await pool.query('UPDATE pointage_modeles SET actif=false WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));
  app.post('/admin/pointage/tache/:id/supprimer', garde(async (req, res) => { await pool.query('UPDATE pointage_taches SET actif=false WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));
  // Corriger / ajouter / supprimer un pointage (oubli d'arrivée ou de départ)
  app.post('/admin/pointage/pointage', garde(async (req, res) => {
    const b = req.body || {}, a = hhmm(b.arrivee), d = hhmm(b.depart);
    if (!b.employe_id || !/^\d{4}-\d{2}-\d{2}$/.test(b.jour || '') || !a) return res.json({ ok: false, message: 'Employée, date et heure d\'arrivée obligatoires' });
    const ta = await horodate(b.jour, a), td = d ? await horodate(b.jour, d) : null;
    if (td && td <= ta) return res.json({ ok: false, message: 'Le départ doit être après l\'arrivée' });
    await pool.query(`INSERT INTO pointage_pointages (employe_id, jour, lieu, arrivee, depart, source) VALUES ($1,$2,$3,$4,$5,'admin')`, [b.employe_id, b.jour, String(b.lieu || LIEU_DEFAUT).slice(0, 60), ta, td]);
    res.json({ ok: true });
  }));
  app.post('/admin/pointage/pointage/:id', garde(async (req, res) => {
    const b = req.body || {}, r0 = await pool.query(`SELECT to_char(jour,'YYYY-MM-DD') AS jour FROM pointage_pointages WHERE id=$1`, [req.params.id]);
    if (!r0.rows[0]) return res.json({ ok: false, message: 'Introuvable' });
    const a = hhmm(b.arrivee), d = hhmm(b.depart);
    if (!a) return res.json({ ok: false, message: 'Heure d\'arrivée invalide' });
    const ta = await horodate(r0.rows[0].jour, a), td = d ? await horodate(r0.rows[0].jour, d) : null;
    if (td && td <= ta) return res.json({ ok: false, message: 'Le départ doit être après l\'arrivée' });
    await pool.query('UPDATE pointage_pointages SET arrivee=$2, depart=$3, lieu=COALESCE($4, lieu), source=\'admin\' WHERE id=$1', [req.params.id, ta, td, b.lieu ? String(b.lieu).slice(0, 60) : null]);
    res.json({ ok: true });
  }));
  app.post('/admin/pointage/pointage/:id/supprimer', garde(async (req, res) => { await pool.query('DELETE FROM pointage_pointages WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

  // Export CSV du mois (pour la paie / le comptable)
  app.get('/admin/pointage/export.csv', async (req, res) => {
    if (!okPw(req)) return res.status(401).send('Mot de passe incorrect');
    const mois = /^\d{4}-\d{2}$/.test(req.query.mois || '') ? req.query.mois : aujourdhui().slice(0, 7);
    const r = await pool.query(`SELECT e.nom, to_char(p.jour,'DD/MM/YYYY') AS jour, p.lieu, to_char(p.arrivee AT TIME ZONE 'Europe/Paris','HH24:MI') AS arrivee,
      to_char(p.depart AT TIME ZONE 'Europe/Paris','HH24:MI') AS depart, ROUND(EXTRACT(EPOCH FROM (p.depart-p.arrivee))/3600::numeric, 2) AS heures
      FROM pointage_pointages p JOIN pointage_employes e ON e.id=p.employe_id WHERE to_char(p.jour,'YYYY-MM')=$1 ORDER BY e.nom, p.jour, p.arrivee`, [mois]);
    const c = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="pointage-${mois}.csv"` });
    res.send('\ufeff' + ['Employée;Date;Lieu;Arrivée;Départ;Heures', ...r.rows.map(x => [x.nom, x.jour, x.lieu, x.arrivee, x.depart, x.heures == null ? '' : String(x.heures).replace('.', ',')].map(c).join(';'))].join('\r\n'));
  });
  // QR code : ouvre WhatsApp avec le message « Pointer <lieu> » prêt à envoyer
  app.get('/admin/pointage/qr.svg', async (req, res) => {
    if (!okPw(req)) return res.status(401).send('Mot de passe incorrect');
    try {
      const lieu = String(req.query.lieu || LIEU_DEFAUT).slice(0, 60);
      const svg = await require('qrcode').toString(`https://wa.me/${BOT_WA}?text=${encodeURIComponent('Pointer ' + lieu)}`, { type: 'svg', margin: 2, width: 320 });
      res.type('image/svg+xml').send(svg);
    } catch (e) { res.status(500).send(e.message); }
  });
}

// ─── Rappel quotidien à Levi (vers 11h) : qui vient aujourd'hui + message prêt à envoyer ───
async function messageDuJour() {
  const iso = aujourdhui(), j = jourSemaine(iso);
  const emps = (await ctx.pool.query('SELECT * FROM pointage_employes WHERE actif=true ORDER BY nom')).rows;
  const blocs = [];
  for (const e of emps) {
    if (ctx.adminPhone && tel9(e.telephone) === tel9(ctx.adminPhone)) continue; // pas le compte de test de Levi
    const pl = (await ctx.pool.query('SELECT lieu, debut, fin FROM pointage_planning WHERE employe_id=$1 AND jour=$2 ORDER BY debut', [e.id, j])).rows;
    if (!pl.length) continue;
    const taches = await tachesDuJour(e, iso);
    const lieuEn = x => (x === CLAUDE ? "Claude's place" : x);
    const quand = pl.map(x => `${lieuEn(x.lieu)} ${x.debut}-${x.fin}`).join(', then ');
    const quandFr = pl.map(x => `${x.lieu} ${x.debut.replace(':', 'h')}-${x.fin.replace(':', 'h')}`).join(' puis ');
    const liste = taches.map(t => `${t.n}. ${t.libelle}`).join('\n');
    const pret = `Hello ${e.nom}! Today: ${quand}.${taches.length ? `\n\nYour tasks today:\n${liste}` : ''}\n\nWrite "I'm coming" when you arrive and "I'm going" when you leave. Thank you!`;
    blocs.push(`👤 *${e.nom}* — ${quandFr}\n${taches.length ? `Tâches choisies : ${taches.length}` : '⚠️ Aucune tâche choisie. Ouvre Pointage ménage → Les tâches.'}\n\n📋 *Message prêt pour lui :*\n${pret}`);
  }
  return blocs.length ? `🧹 *Ménage aujourd'hui*\n\n${blocs.join('\n\n──────\n\n')}` : null;
}
async function envoyerRappel() {
  const msg = await messageDuJour();
  if (msg && ctx.adminPhone) await ctx.sendWhatsApp(ctx.adminPhone, msg);
  return !!msg;
}
function demarrerRappel() {
  setInterval(async () => {
    try {
      const p = paris(new Date());
      if (p.getHours() !== 11 || p.getMinutes() >= 5) return;
      const cle = `pointage_rappel_${aujourdhui()}`;
      if (global[cle]) return;
      global[cle] = true;
      await envoyerRappel();
    } catch (e) { console.error('Pointage — rappel :', e.message); }
  }, 60 * 1000);
}

// ─── Rappels à l'employé : arrivée ou départ oublié, d'après son planning ───
const minParis = ts => { const p = paris(new Date(ts)); return p.getHours() * 60 + p.getMinutes(); };
async function unSeulRappel(emp, iso, cle) {
  const r = await ctx.pool.query('INSERT INTO pointage_rappels (employe_id, jour, cle) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1', [emp.id, iso, cle]);
  return r.rowCount > 0;
}
// Heure de départ habituelle (médiane des 8 dernières semaines, même jour) ; sinon fin du planning
async function departHabituel(emp, iso, repli) {
  const r = await ctx.pool.query(`SELECT depart FROM pointage_pointages WHERE employe_id=$1 AND depart IS NOT NULL AND jour < $2::date AND jour >= $2::date - 56 AND EXTRACT(ISODOW FROM jour)=EXTRACT(ISODOW FROM $2::date) ORDER BY jour DESC`, [emp.id, iso]);
  if (r.rows.length < 3) return repli;
  const m = r.rows.map(x => minParis(x.depart)).sort((a, b) => a - b);
  return m[Math.floor(m.length / 2)];
}
async function verifierRappels() {
  const iso = aujourdhui(), pn = minParis(new Date()), j = jourSemaine(iso);
  const emps = (await ctx.pool.query('SELECT * FROM pointage_employes WHERE actif=true')).rows;
  for (const e of emps) {
    const l = L(e);
    const slots = (await ctx.pool.query('SELECT debut, fin FROM pointage_planning WHERE employe_id=$1 AND jour=$2 ORDER BY debut', [e.id, j])).rows;
    if (!slots.length) continue;
    const pts = (await ctx.pool.query('SELECT arrivee, depart FROM pointage_pointages WHERE employe_id=$1 AND jour=$2', [e.id, iso])).rows;
    // Départ oublié : pointage ouvert et heure de fin du créneau dépassée
    const ouv = pts.find(x => !x.depart);
    if (ouv) {
      const am = minParis(ouv.arrivee), s = slots.find(x => minHHMM(x.fin) >= am) || slots[slots.length - 1], fin = await departHabituel(e, iso, minHHMM(s.fin));
      const cle = pn >= fin + 90 ? 'depart2' : pn >= fin + 15 ? 'depart1' : null;
      if (cle && await unSeulRappel(e, iso, cle)) {
        await ctx.sendWhatsApp(e.telephone, l === 'fr'
          ? `⏰ Bonjour ${e.nom} ! Il est ${pad(Math.floor(pn / 60))}h${pad(pn % 60)}. As-tu oublié de pointer ton départ ?\nÉcris « Départ », ou l'heure à laquelle tu es parti, par exemple : « je suis parti à 16h30 ».`
          : `⏰ Hello ${e.nom}! It is ${pad(Math.floor(pn / 60))}:${pad(pn % 60)}. Did you forget to check out?\nWrite "I'm going", or the time you left, for example: "I left at 4:30 pm".`);
      }
      continue;
    }
    // Arrivée oubliée : 30 min après le début du créneau, personne n'a pointé
    for (let i = 0; i < slots.length; i++) {
      const debut = minHHMM(slots[i].debut), fin = minHHMM(slots[i].fin);
      if (pn < debut + 30 || pn >= fin) continue;
      if (pts.some(x => minParis(x.arrivee) >= debut - 60)) continue;
      if (await unSeulRappel(e, iso, 'arrivee' + i)) {
        await ctx.sendWhatsApp(e.telephone, l === 'fr'
          ? `Bonjour ${e.nom} ! Tu étais attendu à ${slots[i].debut.replace(':', 'h')}. Tu viens ? Écris « J'arrive » quand tu es là.`
          : `Hello ${e.nom}! We expected you at ${slots[i].debut}. Are you coming? Write "I'm coming" when you arrive.`);
      }
    }
  }
}
function demarrerRappelsOubli() {
  setInterval(() => { verifierRappels().catch(e => console.error('Pointage — rappels oubli :', e.message)); }, 5 * 60 * 1000);
}

function init(options) {
  ctx = options;
  creerTables().catch(e => console.error('Pointage — tables :', e.message));
  routes();
  demarrerRappel();
  demarrerRappelsOubli();
  console.log('Pointage prêt');
  return { handleText };
}

module.exports = { init, _test: { verifierRappels, parseCommande, PLANNING_TYPE, lieuDepuisTexte, TACHES_GRAND_LOCAL, duree, jourSemaine, tel9, minHHMM } };
