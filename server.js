// language: JavaScript, file: server.js, runtime: Node.js 18+, host: Railway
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
const ADMINS_FILE = path.join(__dirname, 'admins.json');
const BOT_NAME = 'AIZEN V16';
const MENU_IMAGE = 'https://files.catbox.moe/cg1mnp.jpg';
const AUDIO_URL = 'https://files.catbox.moe/PLACEHOLDER.mp3';

// ---------- owners (live + persistent) ----------
function readAdminsLive() {
    const envList = (process.env.ADMINS || '')
        .split(',')
        .map(s => s.replace(/\D/g, ''))
        .filter(Boolean);

    let fileList = [];
    try {
        if (fs.existsSync(ADMINS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(ADMINS_FILE, 'utf8'));
            if (Array.isArray(raw)) {
                fileList = raw.map(n => String(n).replace(/\D/g, '')).filter(Boolean);
            }
        }
    } catch {}

    return new Set([...envList, ...fileList]);
}
const ADMINS = readAdminsLive();
const saveAdminsFile = () => {
    try {
        fs.writeFileSync(ADMINS_FILE, JSON.stringify([...ADMINS], null, 2));
    } catch (e) {
        console.error('saveAdminsFile error:', e.message);
    }
};

// ---------- bans ----------
function loadBans() {
    if (!fs.existsSync(BAN_FILE)) return { numbers: [], groups: [], suspended: [], suspended_names: [] };
    try {
        const raw = JSON.parse(fs.readFileSync(BAN_FILE, 'utf8'));
        return {
            numbers: raw.numbers || [],
            groups: raw.groups || [],
            suspended: raw.suspended || [],
            suspended_names: raw.suspended_names || [],
        };
    } catch {
        return { numbers: [], groups: [], suspended: [], suspended_names: [] };
    }
}
const bans = loadBans();
const saveBans = () => fs.writeFileSync(BAN_FILE, JSON.stringify(bans, null, 2));

// ---------- protection ----------
function loadProt() {
    if (!fs.existsSync(PROT_FILE)) return { groups: {} };
    try {
        const raw = JSON.parse(fs.readFileSync(PROT_FILE, 'utf8'));
        if (!raw || typeof raw !== 'object' || !raw.groups || typeof raw.groups !== 'object') {
            return { groups: {} };
        }
        return raw;
    } catch {
        return { groups: {} };
    }
}
const prot = loadProt();
const saveProt = () => fs.writeFileSync(PROT_FILE, JSON.stringify(prot, null, 2));

const groupProt = jid => {
    if (!prot.groups[jid]) {
        prot.groups[jid] = {
            antilink: false,
            antibot: false,
            antispam: false,
            antidelete: false,
            muted: false,
            welcome: false,
            welcomeText: 'مرحباً @user في @group 👑',
            bye: false,
            byeText: 'وداعاً @user 👋',
        };
    }
    return prot.groups[jid];
};

const warnings = {};
const spamTrack = {};
const recentMessages = new Map();

const toNumber = jid =>
    String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');

const isBannedNumber = jid => bans.numbers.includes(toNumber(jid));
const isBannedGroup = jid => bans.groups.includes(String(jid || ''));
const isSuspendedGroup = jid => bans.suspended.includes(String(jid || ''));

function banNumber(jid) {
    const n = toNumber(jid);
    if (!n) return false;
    if (!bans.numbers.includes(n)) {
        bans.numbers.push(n);
        saveBans();
    }
    return true;
}
function unbanNumber(jid) {
    const n = toNumber(jid);
    const i = bans.numbers.indexOf(n);
    if (i === -1) return false;
    bans.numbers.splice(i, 1);
    saveBans();
    return true;
}
function banGroup(jid) {
    const g = String(jid || '');
    if (!g) return false;
    if (!bans.groups.includes(g)) {
        bans.groups.push(g);
        saveBans();
    }
    const si = bans.suspended.indexOf(g);
    if (si !== -1) {
        bans.suspended.splice(si, 1);
        saveBans();
    }
    return true;
}
function unbanGroup(jid) {
    const g = String(jid || '');
    const i = bans.groups.indexOf(g);
    if (i === -1) return false;
    bans.groups.splice(i, 1);
    saveBans();
    return true;
}
function suspendGroup(jid, name) {
    const g = String(jid || '');
    if (!g) return false;
    if (!bans.suspended.includes(g)) {
        bans.suspended.push(g);
        saveBans();
    }
    if (name && !bans.suspended_names.includes(name)) {
        bans.suspended_names.push(name);
        saveBans();
    }
    return true;
}
function unsuspendGroup(jid) {
    const g = String(jid || '');
    const i = bans.suspended.indexOf(g);
    if (i === -1) return false;
    bans.suspended.splice(i, 1);
    const ni = bans.suspended_names.indexOf(g);
    if (ni !== -1) bans.suspended_names.splice(ni, 1);
    saveBans();
    return true;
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
        jid,
        subject: String(meta?.subject || '').trim(),
    }));
    return (
        entries.find(e => e.subject.toLowerCase() === q) ||
        entries.find(e => e.subject.toLowerCase().startsWith(q)) ||
        entries.find(e => e.subject.toLowerCase().includes(q)) ||
        null
    );
}

// ---------- helpers ----------
const LINK_RE = /(https?:\/\/|www\.)\S+/i;
const BOT_NAME_RE = /\b(bot|ai|assistant|brat|zarf|aizen)\b/i;
const participantJid = p => p?.id || p?.jid || p?.lid || '';

async function react(msg, emoji) {
    try {
        if (!msg.key?.id || !msg.key?.remoteJid) return;
        await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } });
    } catch {}
}
async function removeMember(groupJid, userJid) {
    try {
        await sock.groupParticipantsUpdate(groupJid, [jidNormalizedUser(userJid)], 'remove');
        return true;
    } catch {
        return false;
    }
}
function looksLikeBot(msg) {
    if (BOT_NAME_RE.test(msg.pushName || '')) return true;
    return /:\d+@(s\.whatsapp\.net|lid)$/.test(msg.key.participant || '');
}
function memberHasLinkedDevice(p) {
    const fields = [p?.id, p?.jid, p?.lid, p?.phoneNumber, p?.participant].filter(Boolean);
    return fields.some(f => /:\d+@(s\.whatsapp\.net|lid)$/.test(String(f)));
}
function formatText(tpl, { user, group }) {
    return String(tpl || '').replace(/@user/g, '@' + user).replace(/@group/g, group);
}

// ---------- state ----------
let sock = null;
let connected = false;
let userJid = null;
let pairingCode = null;
let qrString = null;
let qrImage = null;
let groupCache = {};
let starting = false;
const startTime = Date.now();

function sectionText(section) {
    const map = {
        main: `┌───「 *الرئيسية* 」───┐
│ أوامر عامة
│
│ 🔧 .menu — هادي القائمة
│ 🔧 .ping — سرعة + uptime
│ 🔧 .audio — إرسال الصوت
│ 👑 .TANSIB <رقم> — إضافة مالك
└───────────────┘`,
        groups: `┌───「 *المجموعات* 」───┐
│ إدارة:
│ • 9wd <اسم> | 9wd — تعليق
│ • unsuspend <اسم> | group
│ • Zarf — طرد غير الأدمن
│ • kick @user | رقم
│ • ban @user | رقم | group <اسم>
│ • unban @user | رقم | group <اسم>
│ • groups | bans | protect
│ حماية:
│ • antilink | antibot | antispam | antidelete on|off
│ • mute | unmute | 7el | Sed
│ • welcome on|off | welcome <نص>
│ • bye on|off | bye <نص>
│ • warn @user [سبب] | warnings | resetwarn @user
│ • scan | status
└───────────────┘`,
        media: `┌───「 *الوسائط* 」───┐
│ صور · صوت · ستيكر
│
│ 🔧 .audio — صوت TRAKELLA
│ 🔧 .menu — الصورة + القائمة
└───────────────┘`,
        fun: `┌───「 *الترفيه* 」───┐
│ 10 ألعاب + ترفيه
│ (قريباً)
└───────────────┘`,
        tools: `┌───「 *الأدوات* 」───┐
│ 🔧 .menu
│ 🔧 .ping
│ 🔧 .audio
│ 🔧 .TANSIB <رقم>
└───────────────┘`,
    };
    return map[section] || map.main;
}

// ---------- socket ----------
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
                try {
                    qrImage = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
                } catch {
                    qrImage = null;
                }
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
            try {
                groupCache = await sock.groupFetchAllParticipating() || {};
            } catch {}
        };
        sock.ev.on('groups.update', refreshGroups);

        sock.ev.on('group-participants.update', async (ev) => {
            try {
                const { id, participants, action } = ev;
                const meta = await sock.groupMetadata(id);
                const subject = meta?.subject || id;
                const cfg = groupProt(id);

                if (action === 'promote' || action === 'demote') {
                    const verb = action === 'promote' ? 'promoted' : 'demoted';
                    const actor = ev.author ? jidNormalizedUser(ev.author) : '';
                    const mentions = participants.map(p => jidNormalizedUser(p));
                    const tags = mentions.map(j => '@' + toNumber(j)).join(' ');
                    const actorTag = actor ? '@' + toNumber(actor) : '';
                    const lineTxt = actorTag ? `${actorTag} ${verb} ${tags}` : `${tags} ${verb}`;
                    await sock.sendMessage(id, {
                        text: lineTxt,
                        mentions: actor ? [actor, ...mentions] : mentions,
                    });
                    return;
                }
                if (action === 'add') {
                    for (const p of participants) {
                        const jid = jidNormalizedUser(p);
                        if (cfg.welcome) {
                            await sock.sendMessage(id, {
                                text: formatText(cfg.welcomeText, { user: toNumber(jid), group: subject }),
                                mentions: [jid],
                            });
                        }
                    }
                    return;
                }
                if (action === 'remove') {
                    for (const p of participants) {
                        const jid = jidNormalizedUser(p);
                        if (cfg.bye) {
                            await sock.sendMessage(id, {
                                text: formatText(cfg.byeText, { user: toNumber(jid), group: subject }),
                                mentions: [jid],
                            });
                        }
                    }
                    return;
                }
            } catch (e) {
                console.error('group-participants error:', e.message);
            }
        });

        sock.ev.on('messages.update', async (updates) => {
            for (const u of updates) {
                try {
                    const stub = u.update?.messageStubType;
                    const isRevoke = stub === 0 || u.update?.message?.protocolMessage?.type === 0;
                    if (!isRevoke) continue;
                    const key = u.key || {};
                    const groupJid = key.remoteJid || '';
                    if (!groupJid.endsWith('@g.us')) continue;
                    const cfg = groupProt(groupJid);
                    if (!cfg.antidelete) continue;
                    const orig = recentMessages.get(key.id);
                    if (!orig) continue;
                    const senderJid = orig.sender || key.participant || key.remoteJid;
                    await sock.sendMessage(groupJid, {
                        text: `🗑️ antidelete: @${toNumber(senderJid)} مسح:\n\n"${orig.text}"`,
                        mentions: [senderJid],
                    });
                } catch {}
            }
        });

        // owner check: live read from disk + fromMe
        const isOwner = (msg) => {
            const key = msg?.key || {};
            if (key.fromMe) return true;
            const live = readAdminsLive();
            if (!live.size) return false;
            const candidates = [key.participant, key.remoteJid, msg.participant, msg.senderPn]
                .filter(Boolean)
                .map(toNumber);
            return candidates.some(n => live.has(n));
        };

        const isGroupAdmin = async (msg) => {
            const here = msg.key.remoteJid;
            if (!here.endsWith('@g.us')) return false;
            const sender = msg.key.participant || here;
            try {
                const meta = await sock.groupMetadata(here);
                const entry = meta.participants.find(p => jidNormalizedUser(p.id) === jidNormalizedUser(sender));
                return !!(entry && entry.admin);
            } catch {
                return false;
            }
        };

        const groupsListText = async () => {
            await refreshGroups();
            const entries = Object.entries(groupCache);
            if (!entries.length) return 'لا توجد مجموعات';
            const lines = entries.map(([jid, meta], i) => `${i + 1}. ${meta?.subject || jid}  (${jid.split('@')[0]})`);
            return '📋 قائمة القروبات:\n\n' + lines.join('\n') + '\n\nاكتب: 9wd <الاسم> أو ban group <الاسم>';
        };

        const botIsAdmin = (meta) => {
            const botNum = toNumber(sock.user.id);
            const entry = meta.participants.find(p =>
                toNumber(p.id) === botNum || toNumber(p.lid) === botNum || toNumber(p.jid) === botNum
            );
            return !!(entry && entry.admin);
        };

        // ---------- owner commands ----------
        const handleOwnerCmd = async (text, msg) => {
            const here = msg.key.remoteJid;
            const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
            const parts = text.trim().split(/\s+/);
            const sub = (parts[0] || '').toLowerCase();
            const arg = parts[1];
            const rest = parts.slice(1).join(' ').trim();

            const ownerWords = ['groups', 'zarf', '9wd', 'unsuspend', 'ban', 'unban', 'bans', 'protect', 'kick'];
            if (!ownerWords.includes(sub)) return null;

            if (sub === 'groups') {
                await react(msg, '🗂️');
                return await groupsListText();
            }

            if (sub === 'zarf') {
                await react(msg, '💀');
                if (!here.endsWith('@g.us')) return 'ليست مجموعة';
                const meta = await sock.groupMetadata(here);
                if (!botIsAdmin(meta)) return 'البوت ليس أدمن';
                const botNum = toNumber(sock.user.id);
                const senderJid = jidNormalizedUser(msg.key.participant || msg.key.remoteJid);
                const targets = meta.participants
                    .filter(p => !p.admin)
                    .map(p => jidNormalizedUser(p.id || p.jid || p.lid))
                    .filter(jid => jid && toNumber(jid) !== botNum && jid !== senderJid);
                if (!targets.length) return 'لا يوجد أعضاء غير أدمن';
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
                return `تم طرد ${kicked}/${targets.length}`;
            }

            if (sub === 'kick') {
                await react(msg, '👢');
                if (!here.endsWith('@g.us')) return 'ليست مجموعة';
                const meta = await sock.groupMetadata(here);
                if (!botIsAdmin(meta)) return 'البوت ليس أدمن';
                let targetJid = mentioned[0] || null;
                if (!targetJid && arg && /^\d{10,}$/.test(arg.replace(/\D/g, ''))) {
                    targetJid = arg.replace(/\D/g, '') + '@s.whatsapp.net';
                }
                if (!targetJid) return 'استعمل: kick @user | 2126xxxxxxxx';
                const ok = await removeMember(here, targetJid);
                return ok ? `تم طرد @${toNumber(targetJid)}` : 'فشل الطرد';
            }

            if (sub === '9wd') {
                await react(msg, '💀');
                await refreshGroups();
                const name = rest || arg || '';
                if (!name) {
                    const subj = groupCache[here]?.subject || here;
                    return suspendGroup(here, subj) ? `تم تعليق: ${subj}` : 'فشل';
                }
                const hit = resolveGroupByName(name, groupCache);
                if (!hit) return `المجموعة غير موجودة: ${name}\n` + await groupsListText();
                return suspendGroup(hit.jid, hit.subject) ? `تم تعليق: ${hit.subject}` : 'فشل';
            }

            if (sub === 'unsuspend') {
                await react(msg, '♻️');
                await refreshGroups();
                const name = rest || arg || '';
                if (!name) return 'استعمل: unsuspend <اسم> | group';
                if (name.toLowerCase() === 'group') return unsuspendGroup(here) ? 'تم إلغاء التعليق' : 'غير موجود';
                const hit = resolveGroupByName(name, groupCache);
                if (!hit) return `المجموعة غير موجودة: ${name}\n` + await groupsListText();
                return unsuspendGroup(hit.jid) ? `تم إلغاء التعليق: ${hit.subject}` : 'غير موجود';
            }

            if (sub === 'ban') {
                await react(msg, '⛔');
                if (arg === 'group') {
                    const name = rest.replace(/^group\s*/i, '').trim();
                    await refreshGroups();
                    if (!name) return banGroup(here) ? 'تم حظر المجموعة' : 'فشل';
                    const hit = resolveGroupByName(name, groupCache);
                    if (!hit) return `المجموعة غير موجودة: ${name}\n` + await groupsListText();
                    return banGroup(hit.jid) ? `تم حظر المجموعة: ${hit.subject}` : 'فشل';
                }
                let did = false;
                for (const jid of mentioned) did = banNumber(jid) || did;
                if (!did && arg) did = banNumber(arg);
                return did ? 'تم حظر الرقم' : 'استعمل: ban @user | 1234567890 | group [اسم]';
            }

            if (sub === 'unban') {
                await react(msg, '✅');
                if (arg === 'group') {
                    const name = rest.replace(/^group\s*/i, '').trim();
                    await refreshGroups();
                    if (!name) return unbanGroup(here) ? 'تم إلغاء حظر المجموعة' : 'غير موجود';
                    const hit = resolveGroupByName(name, groupCache);
                    if (!hit) return `المجموعة غير موجودة: ${name}\n` + await groupsListText();
                    return unbanGroup(hit.jid) ? `تم إلغاء حظر المجموعة: ${hit.subject}` : 'غير موجود';
                }
                let did = false;
                for (const jid of mentioned) did = unbanNumber(jid) || did;
                if (!did && arg) did = unbanNumber(arg);
                return did ? 'تم إلغاء حظر الرقم' : 'غير موجود';
            }

            if (sub === 'bans') {
                await react(msg, '♟️');
                return `الأرقام:   ${bans.numbers.join(', ') || 'لا شيء'}\n` +
                       `المجموعات:    ${bans.groups.join(', ') || 'لا شيء'}\n` +
                       `المعلقة: ${bans.suspended_names.join(', ') || bans.suspended.join(', ') || 'لا شيء'}`;
            }

            if (sub === 'protect') {
                await react(msg, '🛡️');
                if (!here.endsWith('@g.us')) return 'ليست مجموعة';
                const p = groupProt(here);
                return `┌───「 *الحماية* 」───┐\n` +
                       `│ antilink: ${p.antilink ? 'مفعل' : 'معطل'}\n` +
                       `│ antibot: ${p.antibot ? 'مفعل' : 'معطل'}\n` +
                       `│ antispam: ${p.antispam ? 'مفعل' : 'معطل'}\n` +
                       `│ antidelete: ${p.antidelete ? 'مفعل' : 'معطل'}\n` +
                       `│ muted: ${p.muted ? 'مغلق' : 'مفتوح'}\n` +
                       `│ welcome: ${p.welcome ? 'مفعل' : 'معطل'}\n` +
                       `│ bye: ${p.bye ? 'مفعل' : 'معطل'}\n` +
                       `└───────────────┘`;
            }

            return null;
        };

        // ---------- PROTECTION ----------
        const handleProtection = async (text, msg) => {
            const here = msg.key.remoteJid;
            const body = text.trim();
            const parts = body.split(/\s+/);
            const sub = (parts[0] || '').toLowerCase();
            const arg = (parts[1] || '').toLowerCase();

            const protWords = ['scan', 'status', 'antilink', 'antibot', 'antispam', 'antidelete', 'mute', 'unmute', '7el', 'sed', 'welcome', 'bye', 'warn', 'warnings', 'warns', 'resetwarn'];
            if (!protWords.includes(sub)) return null;
            if (!here.endsWith('@g.us')) return 'ليست مجموعة';
            const p = groupProt(here);

            if (sub === 'scan') {
                await react(msg, '🔍');
                const meta = await sock.groupMetadata(here);
                const linked = meta.participants.filter(memberHasLinkedDevice).map(participantJid);
                if (!linked.length) return 'لا يوجد أعضاء بأجهزة مرتبطة';
                const tags = linked.map(j => '@' + toNumber(j)).join(' ');
                await sock.sendMessage(here, { text: `الأجهزة المرتبطة (${linked.length}):\n${tags}`, mentions: linked });
                return null;
            }

            if (sub === 'status' || sub === '') {
                await react(msg, '🛡️');
                return `┌───「 *الحماية* 」───┐\n` +
                       `│ antilink: ${p.antilink ? 'مفعل' : 'معطل'}\n` +
                       `│ antibot: ${p.antibot ? 'مفعل' : 'معطل'}\n` +
                       `│ antispam: ${p.antispam ? 'مفعل' : 'معطل'}\n` +
                       `│ antidelete: ${p.antidelete ? 'مفعل' : 'معطل'}\n` +
                       `│ muted: ${p.muted ? 'مغلق' : 'مفتوح'}\n` +
                       `│ welcome: ${p.welcome ? 'مفعل' : 'معطل'}\n` +
                       `│ bye: ${p.bye ? 'مفعل' : 'معطل'}\n` +
                       `└───────────────┘`;
            }

            if (['antilink', 'antibot', 'antispam', 'antidelete'].includes(sub)) {
                if (arg !== 'on' && arg !== 'off') return `⚠️ استعمل: ${sub} on أو ${sub} off.`;
                p[sub] = arg === 'on';
                saveProt();
                await react(msg, arg === 'on' ? '✅' : '❎');
                return arg === 'on' ? `✅ ${sub} مفعل.` : `❎ ${sub} معطل.`;
            }

            if (sub === 'mute' || sub === 'unmute') {
                p.muted = sub === 'mute';
                saveProt();
                await react(msg, p.muted ? '🔇' : '🔊');
                return p.muted ? '🔇 المجموعة مغلقة' : '🔊 المجموعة مفتوحة';
            }
            if (sub === '7el') {
                p.muted = false;
                saveProt();
                await react(msg, '🔋');
                return '🔋 المجموعة مفتوحة';
            }
            if (sub === 'sed') {
                p.muted = true;
                saveProt();
                await react(msg, '🪫');
                return '🪫 المجموعة مغلقة';
            }

            if (sub === 'welcome') {
                if (arg === 'on' || arg === 'off') {
                    p.welcome = arg === 'on';
                    saveProt();
                    await react(msg, arg === 'on' ? '✅' : '❎');
                    return `welcome: ${arg}`;
                }
                const custom = body.replace(/^welcome\s*/i, '').trim();
                if (custom) {
                    p.welcomeText = custom;
                    saveProt();
                    await react(msg, '✅');
                    return 'تم تعيين نص الترحيب';
                }
                return 'استعمل: welcome on|off | welcome <نص>';
            }

            if (sub === 'bye') {
                if (arg === 'on' || arg === 'off') {
                    p.bye = arg === 'on';
                    saveProt();
                    await react(msg, arg === 'on' ? '✅' : '❎');
                    return `bye: ${arg}`;
                }
                const custom = body.replace(/^bye\s*/i, '').trim();
                if (custom) {
                    p.byeText = custom;
                    saveProt();
                    await react(msg, '✅');
                    return 'تم تعيين نص الوداع';
                }
                return 'استعمل: bye on|off | bye <نص>';
            }

            if (sub === 'warn') {
                const mention = (msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [])[0];
                const targetJid = mention || (arg && /^\d{10,}$/.test(arg) ? arg + '@s.whatsapp.net' : null);
                if (!targetJid) return 'استعمل: warn @user [سبب]';
                const num = toNumber(targetJid);
                const reason = body.replace(/^warn\s*/i, '').replace(/\S+\s*/, '').trim() || 'بدون سبب';
                if (!warnings[here]) warnings[here] = {};
                warnings[here][num] = (warnings[here][num] || 0) + 1;
                const w = warnings[here][num];
                await react(msg, '⚠️');
                if (w >= 3) {
                    await removeMember(here, targetJid);
                    delete warnings[here][num];
                    return `⚠️ تحذير 3/3 — تم طرد @${num} (${reason})`;
                }
                return `⚠️ تحذير ${w}/3 @${num} (${reason})`;
            }

            if (sub === 'warnings' || sub === 'warns') {
                await react(msg, '📋');
                const list = Object.entries(warnings[here] || {});
                if (!list.length) return 'لا توجد تحذيرات';
                return 'التحذيرات:\n' + list.map(([n, c]) => `@${n}: ${c}/3`).join('\n');
            }

            if (sub === 'resetwarn') {
                await react(msg, '♻️');
                const mention = (msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [])[0];
                if (!mention) return 'استعمل: resetwarn @user';
                const num = toNumber(mention);
                if (warnings[here] && warnings[here][num]) {
                    delete warnings[here][num];
                    return `تم مسح تحذيرات @${num}`;
                }
                return 'لا توجد تحذيرات لهذا العضو';
            }

            return null;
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
            const isAdmin = !!(entry && entry.admin);

            if (p.muted && !isAdmin) {
                try {
                    await sock.sendMessage(here, {
                        delete: { remoteJid: here, fromMe: false, id: msg.key.id, participant: senderJid },
                    });
                } catch {}
                return true;
            }
            if (isAdmin) return false;

            if (p.antilink && LINK_RE.test(text)) {
                try {
                    await sock.sendMessage(here, {
                        delete: { remoteJid: here, fromMe: false, id: msg.key.id, participant: senderJid },
                    });
                } catch {}
                await removeMember(here, senderJid);
                await sock.sendMessage(here, { text: `antilink: تم طرد @${senderNum}`, mentions: [senderJid] });
                return true;
            }
            if (p.antibot && looksLikeBot(msg)) {
                await removeMember(here, senderJid);
                await sock.sendMessage(here, { text: `antibot: تم طرد @${senderNum}`, mentions: [senderJid] });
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
                        await sock.sendMessage(here, {
                            text: `antispam: تم طرد @${senderNum} (3 تحذيرات)`,
                            mentions: [senderJid],
                        });
                    } else {
                        await sock.sendMessage(here, {
                            text: `antispam: تحذير ${w}/3 @${senderNum}`,
                            mentions: [senderJid],
                        });
                    }
                    return true;
                }
            }
            return false;
        };

        // ---------- .menu / .ping / .TANSIB / .audio ----------
        const handlePublic = async (text, msg) => {
            const here = msg.key.remoteJid;
            const trimmed = text.trim();

            if (/^\.menu$/i.test(trimmed)) {
                await react(msg, '⚡');
                try {
                    await sock.sendMessage(here, {
                        image: { url: MENU_IMAGE },
                        caption: `┌───「 *${BOT_NAME}* 」───┐\n│ 📂 اختر قسماً من القائمة\n└───────────────┘`,
                    }, { quoted: msg });
                } catch {}

                try {
                    await sock.sendMessage(here, {
                        text: `┌───「 *${BOT_NAME}* 」───┐\n│ 📂 الأقسام\n│ اختر قسماً من القائمة\n└───────────────┘`,
                        footer: 'AIZEN V16',
                        title: 'Menu',
                        buttonText: 'Select',
                        sections: [
                            {
                                title: 'الأقسام 📁',
                                rows: [
                                    { title: '🏠 الرئيسية', description: 'أوامر عامة', rowId: 'sec:main' },
                                    { title: '👥 المجموعات', description: 'إدارة + حماية', rowId: 'sec:groups' },
                                    { title: '🎨 الوسائط', description: 'صور · صوت · ستيكر', rowId: 'sec:media' },
                                    { title: '🎮 الترفيه', description: '10 ألعاب + ترفيه', rowId: 'sec:fun' },
                                    { title: '🛠️ الأدوات', description: 'أدوات · fik · dd', rowId: 'sec:tools' },
                                ],
                            },
                        ],
                    }, { quoted: msg });
                } catch (e) {
                    console.error('list send error:', e.message);
                }
                return true;
            }

            if (/^\.ping$/i.test(trimmed)) {
                await react(msg, '🌐');
                const t0 = Date.now();
                const ms = Date.now() - t0;
                const up = Math.floor((Date.now() - startTime) / 1000);
                const h = Math.floor(up / 3600);
                const m = Math.floor((up % 3600) / 60);
                const s = up % 60;
                await sock.sendMessage(here, {
                    text: `┌───「 *${BOT_NAME}* 」───┐\n│ 🔵 : Pong!\n│ ⚡ : ${ms + 1}ms\n│ 🤖 : Online\n│ ⏱ : ${h}h ${m}m ${s}s\n└───「 *AIZEN* 」───┘`,
                }, { quoted: msg });
                return true;
            }

            if (/^\.audio$/i.test(trimmed)) {
                await react(msg, '🎵');
                try {
                    await sock.sendMessage(here, {
                        audio: { url: AUDIO_URL },
                        mimetype: 'audio/mp4',
                        ptt: false,
                    }, { quoted: msg });
                } catch {
                    await sock.sendMessage(here, { text: 'تعذر إرسال الصوت' }, { quoted: msg });
                }
                return true;
            }

            if (/^\.tansib\b/i.test(trimmed)) {
                await react(msg, '✅');
                if (!isOwner(msg)) {
                    await sock.sendMessage(here, { text: 'المالك فقط يمكنه .TANSIB' }, { quoted: msg });
                    return true;
                }
                const num = trimmed.replace(/^\.tansib\s*/i, '').replace(/\D/g, '');
                if (!num) {
                    await sock.sendMessage(here, { text: 'استعمل: .TANSIB 2126xxxxxxxx' }, { quoted: msg });
                    return true;
                }
                ADMINS.add(num);
                saveAdminsFile();
                await sock.sendMessage(here, { text: `✅ تمت إضافة مالك: ${num}` }, { quoted: msg });
                return true;
            }

            return false;
        };

        // ---------- list reply ----------
        const handleListReply = async (msg) => {
            try {
                const listReply = msg.message?.listResponseMessage;
                if (listReply) {
                    const id = listReply.singleSelectReply?.selectedRowId || '';
                    if (!id.startsWith('sec:')) return false;
                    await react(msg, '📂');
                    await sock.sendMessage(msg.key.remoteJid, { text: sectionText(id.slice(4)) }, { quoted: msg });
                    return true;
                }
                const inter = msg.message?.interactiveResponseMessage;
                if (inter) {
                    let params = inter.nativeFlowResponseMessage?.paramsJson;
                    if (params) {
                        try { params = JSON.parse(params); } catch {}
                        const id = params?.id || params?.selectedId || params?.rowId || '';
                        if (typeof id === 'string' && id.startsWith('sec:')) {
                            await react(msg, '📂');
                            await sock.sendMessage(msg.key.remoteJid, { text: sectionText(id.slice(4)) }, { quoted: msg });
                            return true;
                        }
                    }
                }
            } catch (e) {
                console.error('list reply error:', e.message);
            }
            return false;
        };

        // ---------- messages ----------
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                if (!msg.message) continue;
                if (shouldDrop(msg)) continue;

                try {
                    if (await handleListReply(msg)) continue;
                } catch (e) {
                    console.error('list reply error:', e.message);
                }

                const text =
                    msg.message.conversation ||
                    msg.message.extendedTextMessage?.text ||
                    msg.message.imageMessage?.caption || '';

                if (text && msg.key?.id) {
                    recentMessages.set(msg.key.id, {
                        jid: msg.key.remoteJid,
                        text,
                        sender: msg.key.participant || msg.key.remoteJid,
                        ts: Date.now(),
                    });
                    if (recentMessages.size > 500) {
                        const oldest = [...recentMessages.keys()].slice(0, 100);
                        for (const k of oldest) recentMessages.delete(k);
                    }
                }

                if (!text) continue;
                const trimmed = text.trim();

                if (/^\.(menu|ping|tansib|audio)\b/i.test(trimmed)) {
                    try {
                        if (await handlePublic(trimmed, msg)) continue;
                    } catch (e) {
                        console.error('public cmd error:', e.message);
                    }
                }

                const ownerReply = await handleOwnerCmd(trimmed, msg).catch(e => {
                    console.error('owner cmd error:', e.message);
                    return null;
                });
                if (ownerReply !== null) {
                    if (!isOwner(msg)) continue;
                    if (ownerReply) {
                        await sock.sendMessage(msg.key.remoteJid, { text: ownerReply }, { quoted: msg });
                    }
                    continue;
                }

                const protReply = await handleProtection(trimmed, msg).catch(e => {
                    console.error('protection error:', e.message);
                    return null;
                });
                if (protReply !== null) {
                    if (!(await isGroupAdmin(msg))) {
                        await sock.sendMessage(msg.key.remoteJid, { text: 'للأدمن فقط.' }, { quoted: msg });
                        continue;
                    }
                    if (protReply) {
                        await sock.sendMessage(msg.key.remoteJid, { text: protReply }, { quoted: msg });
                    }
                    continue;
                }

                try {
                    const handled = await runProtection(trimmed, msg);
                    if (handled) continue;
                } catch (e) {
                    console.error('prot error:', e.message);
                }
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
.ok{color:#6f6}.bad{color:#f66}img{background:#fff;padding:8px;border-radius:8px;max-width:260px}</style></head><body>
<h2>Aizen</h2><p id="st">loading…</p><div id="qrbox"></div>
<div><input id="ph" placeholder="phone e.g. 212691011002" /> <button onclick="pair()">Get pairing code</button></div>
<pre id="out"></pre>
<script>
async function poll(){
  const s = await (await fetch('/api/status')).json();
  document.getElementById('st').innerHTML = s.connected
    ? '<span class="ok">connected as '+s.user+'</span>'
    : '<span class="bad">not connected</span>'+(s.pairingCode?' — code: <b>'+s.pairingCode+'</b>':'');
  const qb = document.getElementById('qrbox');
  if(!s.connected && s.qrImage){ qb.innerHTML = '<p>Scan with WhatsApp → Linked Devices → Link a Device</p><img src="'+s.qrImage+'" />'; } else qb.innerHTML = '';
  setTimeout(poll, 2500);
}
async function pair(){
  const phone = document.getElementById('ph').value.trim(); if(!phone) return;
  const r = await (await fetch('/api/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone})})).json();
  document.getElementById('out').textContent = JSON.stringify(r,null,2); poll();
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
        try {
            qrImage = await QRCode.toDataURL(qrString, { margin: 1, width: 320 });
        } catch {}
    }
    res.json({ qrImage, qr: qrString });
});

app.get('/api/status', (req, res) => {
    res.json({ connected, user: userJid, pairingCode, qrImage, bans, admins: [...readAdminsLive()] });
});
app.get('/api/bans', (req, res) => res.json(bans));

app.listen(PORT, () => console.log(`[${BOT_NAME}] panel on :${PORT}`));
startSocket().catch(e => console.error('boot:', e.message));
