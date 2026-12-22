// language: JavaScript, file: server.js, runtime: Node.js 18+, host: Render/Railway/Fly
// Aizen — WhatsApp bot with group protection.
// Panel: /  |  /api/pair  |  /api/qr  |  /api/status  |  /api/bans
// Command classes:
//   Aizen!         owner-only (your ADMINS number, any chat):
//                  Aizen! ban @user | number | group
//                  Aizen! unban @user | number | group
//                  Aizen! bans
//                  Aizen! 9wd <name> | 9wd      (suspend group)
//                  Aizen! unsuspend <name> | group
//                  Aizen! Zarf                  (kick all non-admins in current group)
//   PROTECTION'S   group admin only (group chats):
//                  PROTECTION'S antilink on|off
//                  PROTECTION'S antibot on|off
//                  PROTECTION'S antispam on|off
//                  PROTECTION'S scan            (tag members with linked devices)
//                  PROTECTION'S status          (show guard states)
const fs = require('fs');
const path = require('path');
const express = require('express');
const pino = require('pino');
const QRCode = require('qrcode');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    jidNormalizedUser,
} = require('@whiskeysockets/baileys');

const PORT = process.env.PORT || 3000;
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');
const BAN_FILE = path.join(__dirname, 'bans.json');
const PROT_FILE = path.join(__dirname, 'protect.json');
const ADMINS = new Set((process.env.ADMINS || '').split(',').filter(Boolean));
const BOT_NAME = 'Aizen';

// ---------- ban / suspend store ----------
function loadBans() {
    if (!fs.existsSync(BAN_FILE)) return { numbers: [], groups: [], suspended: [], suspended_names: [] };
    try {
        const raw = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
        return {
            numbers: raw.numbers || [], groups: raw.groups || [],
            suspended: raw.suspended || [], suspended_names: raw.suspended_names || [],
        };
    } catch { return { numbers: [], groups: [], suspended: [], suspended_names: [] }; }
}
const bans = loadBans();
const saveBans = () => fs.writeFileSync(BAN_FILE, JSON.stringify(bans, null, 2));

// ---------- protection store ----------
function loadProt() {
    if (!fs.existsSync(PROT_FILE)) return { groups: {} };
    try { return JSON.parse(fs.readFileSync(PROT_FILE, 'utf8')) || { groups: {} }; }
    catch { return { groups: {} }; }
}
const prot = loadProt();
const saveProt = () => fs.writeFileSync(PROT_FILE, JSON.stringify(prot, null, 2));
function groupProt(jid) {
    if (!prot.groups[jid]) prot.groups[jid] = { antilink: false, antibot: false, antispam: false };
    return prot.groups[jid];
}
const warnings = {};
const spamTrack = {};

const toNumber = jid => String(jid || '').split('@')[0].split(':')[0];
const isBannedNumber = jid => bans.numbers.includes(toNumber(jid));
const isBannedGroup  = jid => bans.groups.includes(String(jid || ''));
const isSuspendedGroup = jid => bans.suspended.includes(String(jid || ''));

function banNumber(jid) {
    const n = toNumber(jid); if (!n) return false;
    if (!bans.numbers.includes(n)) { bans.numbers.push(n); saveBans(); }
    return true;
}
function unbanNumber(jid) {
    const n = toNumber(jid); const i = bans.numbers.indexOf(n);
    if (i === -1) return false; bans.numbers.splice(i, 1); saveBans(); return true;
}
function banGroup(jid) {
    const g = String(jid || ''); if (!g) return false;
    if (!bans.groups.includes(g)) { bans.groups.push(g); saveBans(); }
    const si = bans.suspended.indexOf(g);
    if (si !== -1) { bans.suspended.splice(si, 1); saveBans(); }
    return true;
}
function unbanGroup(jid) {
    const g = String(jid || ''); const i = bans.groups.indexOf(g);
    if (i === -1) return false; bans.groups.splice(i, 1); saveBans(); return true;
}
function suspendGroup(jid, name) {
    const g = String(jid || ''); if (!g) return false;
    if (!bans.suspended.includes(g)) { bans.suspended.push(g); saveBans(); }
    if (name && !bans.suspended_names.includes(name)) { bans.suspended_names.push(name); saveBans(); }
    return true;
}
function unsuspendGroup(jid) {
    const g = String(jid || ''); const i = bans.suspended.indexOf(g);
    if (i === -1) return false;
    bans.suspended.splice(i, 1);
    const ni = bans.suspended_names.indexOf(g);
    if (ni !== -1) bans.suspended_names.splice(ni, 1);
    saveBans(); return true;
}
function shouldDrop(msg) {
    const key = msg?.key || {};
    const remoteJid = key.remoteJid || '';
    if (isBannedGroup(remoteJid) || isSuspendedGroup(remoteJid)) return true;
    return isBannedNumber(key.participant || remoteJid);
}
function resolveGroupByName(name, groups) {
    const q = String(name || '').trim().toLowerCase();
    if (!q) return null;
    const entries = Object.entries(groups || {}).map(([jid, meta]) => ({
        jid, subject: String(meta?.subject || '').trim(),
    }));
    return (
        entries.find(e => e.subject.toLowerCase() === q) ||
        entries.find(e => e.subject.toLowerCase().startsWith(q)) ||
        entries.find(e => e.subject.toLowerCase().includes(q)) ||
        null
    );
}

// ---------- protection helpers ----------
const LINK_RE = /(https?:\/\/|www\.)\S+/i;
const BOT_NAME_RE = /\b(bot|ai|assistant|brat|zarf|aizen)\b/i;
const hasLinkedDevice = jid => /:\d+@s\.whatsapp\.net$/.test(String(jid || ''));
const participantJid = p => p?.id || p?.jid || '';

async function removeMember(groupJid, userJid) {
    try {
        await sock.groupParticipantsUpdate(groupJid, [jidNormalizedUser(userJid)], 'remove');
        return true;
    } catch { return false; }
}
function looksLikeBot(msg) {
    if (BOT_NAME_RE.test(msg.pushName || '')) return true;
    return hasLinkedDevice(msg.key.participant || '');
}

// ---------- socket + state ----------
let sock = null;
let connected = false;
let userJid = null;
let pairingCode = null;
let qrString = null;
let qrImage = null;
let groupCache = {};
let starting = false;

async function startSocket() {
    if (starting) return;
    starting = true;
    try {
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: [BOT_NAME, 'Chrome', '1.0.0'],
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (u) => {
            const { connection, lastDisconnect, qr } = u;
            if (qr) {
                qrString = qr;
                try { qrImage = await QRCode.toDataURL(qr, { margin: 1, width: 320 }); }
                catch { qrImage = null; }
            }
            if (connection === 'open') {
                connected = true;
                userJid = sock.user?.id || null;
                pairingCode = null;
                qrString = null;
                qrImage = null;
                console.log(`[${BOT_NAME}] connected as`, userJid);
                refreshGroups();
            }
            if (connection === 'close') {
                connected = false;
                const code = lastDisconnect?.error?.output?.statusCode;
                if (code !== DisconnectReason.loggedOut) {
                    console.log(`[${BOT_NAME}] reconnecting...`);
                    starting = false;
                    setTimeout(() => startSocket(), 2000);
                } else {
                    console.log(`[${BOT_NAME}] logged out — delete ./auth to relink`);
                    starting = false;
                }
            }
        });

        const refreshGroups = async () => {
            try { groupCache = await sock.groupFetchAllParticipating() || {}; } catch {}
        };
        sock.ev.on('groups.update', refreshGroups);
        sock.ev.on('group-participants.update', refreshGroups);

        const isOwner = (msg) => {
            if (!ADMINS.size) return false;
            return ADMINS.has(toNumber(msg.key.participant || msg.key.remoteJid));
        };
        const isGroupAdmin = async (msg) => {
            const here = msg.key.remoteJid;
            if (!here.endsWith('@g.us')) return false;
            const sender = msg.key.participant || here;
            try {
                const meta = await sock.groupMetadata(here);
                const entry = meta.participants.find(p => jidNormalizedUser(p.id) === jidNormalizedUser(sender));
                return !!(entry && entry.admin);
            } catch { return false; }
        };

        // ---------- Aizen! class (owner-only) ----------
        const handleAizen = async (text, msg) => {
            if (!/^aizen!\s*/i.test(text)) return null;
            const here = msg.key.remoteJid;
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            const body = text.replace(/^aizen!\s*/i, '').trim();
            const parts = body.split(/\s+/);
            const sub = (parts[0] || '').toLowerCase();
            const arg = parts[1];

            if (sub === 'zarf') {
                if (!here.endsWith('@g.us')) return 'not a group';
                const meta = await sock.groupMetadata(here);
                const botJid = jidNormalizedUser(sock.user.id);
                const botEntry = meta.participants.find(p => jidNormalizedUser(p.id) === botJid);
                if (!botEntry || !botEntry.admin) return 'bot is not admin';
                const senderJid = jidNormalizedUser(msg.key.participant || msg.key.remoteJid);
                const targets = meta.participants
                    .filter(p => !p.admin)
                    .map(p => jidNormalizedUser(p.id))
                    .filter(jid => jid !== botJid && jid !== senderJid);
                if (!targets.length) return 'no non-admin members';
                const results = await Promise.allSettled(
                    targets.map(jid => sock.groupParticipantsUpdate(here, [jid], 'remove'))
                );
                const failed = targets.filter((_, i) => results[i].status === 'rejected');
                let retryOk = 0;
                if (failed.length) {
                    await new Promise(r => setTimeout(r, 1000));
                    const retry = await Promise.allSettled(
                        failed.map(jid => sock.groupParticipantsUpdate(here, [jid], 'remove'))
                    );
                    retryOk = retry.filter(r => r.status === 'fulfilled').length;
                }
                const kicked = results.filter(r => r.status === 'fulfilled').length + retryOk;
                return `kicked ${kicked}/${targets.length}`;
            }

            if (sub === '9wd') {
                await refreshGroups();
                if (!arg) {
                    const subj = groupCache[here]?.subject || here;
                    return suspendGroup(here, subj) ? `suspended: ${subj}` : 'failed';
                }
                const hit = resolveGroupByName(arg, groupCache);
                if (!hit) return `group not found: ${arg}`;
                return suspendGroup(hit.jid, hit.subject) ? `suspended: ${hit.subject}` : 'failed';
            }

            if (sub === 'unsuspend') {
                if (!arg) return 'usage: Aizen! unsuspend <name> | group';
                if (arg === 'group') return unsuspendGroup(here) ? 'group unsuspended' : 'not found';
                await refreshGroups();
                const hit = resolveGroupByName(arg, groupCache);
                if (!hit) return `group not found: ${arg}`;
                return unsuspendGroup(hit.jid) ? `unsuspended: ${hit.subject}` : 'not found';
            }

            if (sub === 'ban') {
                if (arg === 'group') return banGroup(here) ? 'group banned' : 'failed';
                let did = false;
                for (const jid of mentioned) did = banNumber(jid) || did;
                if (!did && arg) did = banNumber(arg);
                return did ? 'number banned' : 'usage: Aizen! ban @user | 1234567890 | group';
            }

            if (sub === 'unban') {
                if (arg === 'group') return unbanGroup(here) ? 'group unbanned' : 'not found';
                let did = false;
                for (const jid of mentioned) did = unbanNumber(jid) || did;
                if (!did && arg) did = unbanNumber(arg);
                return did ? 'number unbanned' : 'not found';
            }

            if (sub === 'bans') {
                return `numbers:   ${bans.numbers.join(', ') || 'none'}\n` +
                       `groups:    ${bans.groups.join(', ') || 'none'}\n` +
                       `suspended: ${bans.suspended_names.join(', ') || bans.suspended.join(', ') || 'none'}`;
            }

            return 'Aizen! commands: ban | unban | bans | 9wd | unsuspend | Zarf';
        };

        // ---------- PROTECTION'S class (group admin) ----------
        const handleProtection = async (text, msg) => {
            if (!/^protection'?s\s*/i.test(text)) return null;
            const here = msg.key.remoteJid;
            if (!here.endsWith('@g.us')) return 'not a group';
            const body = text.replace(/^protection'?s\s*/i, '').trim();
            const parts = body.split(/\s+/);
            const sub = (parts[0] || '').toLowerCase();
            const arg = (parts[1] || '').toLowerCase();
            const p = groupProt(here);

            if (sub === 'scan') {
                const meta = await sock.groupMetadata(here);
                const linked = meta.participants
                    .map(participantJid)
                    .filter(hasLinkedDevice);
                if (!linked.length) return 'no linked-device members detected';
                const tags = linked.map(j => '@' + toNumber(j)).join(' ');
                await sock.sendMessage(here, {
                    text: `linked devices (${linked.length}):\n${tags}`,
                    mentions: linked,
                });
                return null;
            }

            if (sub === 'status' || sub === '') {
                return `antilink: ${p.antilink ? 'on' : 'off'}\n` +
                       `antibot: ${p.antibot ? 'on' : 'off'}\n` +
                       `antispam: ${p.antispam ? 'on' : 'off'}`;
            }

            if (['antilink', 'antibot', 'antispam'].includes(sub)) {
                if (arg !== 'on' && arg !== 'off') return `usage: PROTECTION'S ${sub} on|off`;
                p[sub] = arg === 'on';
                saveProt();
                return `${sub}: ${arg}`;
            }

            return "PROTECTION'S commands: antilink on|off | antibot on|off | antispam on|off | scan | status";
        };

        // ---------- protection pipeline ----------
        const runProtection = async (text, msg) => {
            const here = msg.key.remoteJid;
            if (!here.endsWith('@g.us')) return false;
            const senderJid = msg.key.participant || here;
            const p = groupProt(here);
            const senderNum = toNumber(senderJid);

            const meta = await sock.groupMetadata(here);
            const entry = meta.participants.find(x => jidNormalizedUser(x.id) === jidNormalizedUser(senderJid));
            if (entry && entry.admin) return false;

            if (p.antilink && LINK_RE.test(text)) {
                try { await sock.sendMessage(here, { delete: { remoteJid: here, fromMe: false,
                    id: msg.key.id, participant: senderJid } }); } catch {}
                await removeMember(here, senderJid);
                await sock.sendMessage(here, { text: `antilink: kicked @${senderNum}`, mentions: [senderJid] });
                return true;
            }

            if (p.antibot && looksLikeBot(msg)) {
                await removeMember(here, senderJid);
                await sock.sendMessage(here, { text: `antibot: kicked @${senderNum}`, mentions: [senderJid] });
                return true;
            }

            if (p.antispam) {
                const key = here + '|' + senderNum;
                const now = Date.now();
                if (!spamTrack[key]) spamTrack[key] = [];
                spamTrack[key].push(now);
                spamTrack[key] = spamTrack[key].filter(t => now - t < 3000);
                if (spamTrack[key].length >= 3) {
                    spamTrack[key] = [];
                    if (!warnings[here]) warnings[here] = {};
                    warnings[here][senderNum] = (warnings[here][senderNum] || 0) + 1;
                    const w = warnings[here][senderNum];
                    if (w >= 3) {
                        await removeMember(here, senderJid);
                        delete warnings[here][senderNum];
                        await sock.sendMessage(here, { text: `antispam: kicked @${senderNum} (3 warnings)`, mentions: [senderJid] });
                    } else {
                        await sock.sendMessage(here, { text: `antispam: warning ${w}/3 @${senderNum}`, mentions: [senderJid] });
                    }
                    return true;
                }
            }
            return false;
        };

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                if (shouldDrop(msg)) continue;

                const text =
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    msg.message.imageMessage?.caption ||
                    '';
                if (!text) continue;
                const trimmed = text.trim();

                if (/^aizen!/i.test(trimmed)) {
                    if (!isOwner(msg)) {
                        await sock.sendMessage(msg.key.remoteJid, { text: 'Aizen! is owner-only.' }, { quoted: msg });
                        continue;
                    }
                    try {
                        const reply = await handleAizen(trimmed, msg);
                        if (reply) await sock.sendMessage(msg.key.remoteJid, { text: reply }, { quoted: msg });
                    } catch (e) { console.error('aizen! error:', e.message); }
                    continue;
                }

                if (/^protection'?s/i.test(trimmed)) {
                    if (!(await isGroupAdmin(msg))) {
                        await sock.sendMessage(msg.key.remoteJid, { text: "PROTECTION'S is group-admin only." }, { quoted: msg });
                        continue;
                    }
                    try {
                        const reply = await handleProtection(trimmed, msg);
                        if (reply) await sock.sendMessage(msg.key.remoteJid, { text: reply }, { quoted: msg });
                    } catch (e) { console.error('protection error:', e.message); }
                    continue;
                }

                try {
                    const handled = await runProtection(trimmed, msg);
                    if (handled) continue;
                } catch (e) { console.error('prot error:', e.message); }
            }
        });
    } catch (e) {
        starting = false;
        console.error('startSocket error:', e.message);
    }
}

// ---------- express panel ----------
const app = express();
app.use(express.json());

app.get('/', (req, res) => {
    res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Aizen</title>
<style>body{font-family:system-ui;max-width:560px;margin:2rem auto;padding:0 1rem;background:#0e0e10;color:#eee}
input,button{font-size:1rem;padding:.6rem;border-radius:6px;border:1px solid #333;background:#1a1a1d;color:#eee}
button{cursor:pointer}pre{background:#1a1a1d;padding:1rem;border-radius:6px;overflow:auto}
.ok{color:#6f6}.bad{color:#f66}img{background:#fff;padding:8px;border-radius:8px;max-width:260px}
.row{margin:.8rem 0}</style></head><body>
<h2>Aizen</h2>
<p id="st">loading…</p>
<div class="row">
  <div id="qrbox"></div>
</div>
<div class="row">
  <input id="ph" placeholder="phone e.g. 2348012345678" /> <button onclick="pair()">Get pairing code</button>
</div>
<pre id="out"></pre>
<script>
async function poll(){
  const s = await (await fetch('/api/status')).json();
  document.getElementById('st').innerHTML = s.connected
    ? '<span class="ok">connected as '+s.user+'</span>'
    : '<span class="bad">not connected</span>'+(s.pairingCode?' — code: <b>'+s.pairingCode+'</b>':'');
  const qb = document.getElementById('qrbox');
  if(!s.connected && s.qrImage){
    qb.innerHTML = '<p>Scan with WhatsApp → Linked Devices → Link a Device</p><img src="'+s.qrImage+'" />';
  } else {
    qb.innerHTML = '';
  }
  setTimeout(poll, 2500);
}
async function pair(){
  const phone = document.getElementById('ph').value.trim();
  if(!phone) return;
  const r = await (await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone})})).json();
  document.getElementById('out').textContent = JSON.stringify(r,null,2);
  poll();
}
poll();
</script></body></html>`);
});

app.post('/api/pair', async (req, res) => {
    try {
        const phone = String(req.body?.phone || '').replace(/\D/g, '');
        if (!phone) return res.status(400).json({ ok: false, error: 'phone required' });
        if (connected) return res.json({ ok: true, already: true, user: userJid });
        if (!sock) await startSocket();
        if (!sock.authState.creds.registered) {
            const code = await sock.requestPairingCode(phone);
            pairingCode = code;
            return res.json({ ok: true, pairingCode: code });
        }
        res.json({ ok: true, already: true });
    } catch (e) {
        res.status(500).json({ ok: false, error: e.message });
    }
});

app.get('/api/qr', async (req, res) => {
    if (connected) return res.json({ connected: true, user: userJid });
    if (!sock) await startSocket();
    if (!qrImage && qrString) {
        try { qrImage = await QRCode.toDataURL(qrString, { margin: 1, width: 320 }); } catch {}
    }
    res.json({ qrImage, qr: qrString });
});

app.get('/api/status', (req, res) => {
    res.json({ connected, user: userJid, pairingCode, qrImage, bans });
});
app.get('/api/bans', (req, res) => res.json(bans));

app.listen(PORT, () => console.log(`[${BOT_NAME}] panel on :${PORT}`));
startSocket().catch(e => console.error('boot:', e.message));
