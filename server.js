import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import { signIdentity, verifyWebhook, eventSummary, isOnboardedAccount } from './integration.js';

const env = process.env;
const origins = new Set((env.ALLOWED_ORIGINS || 'https://brandcollabz.in').split(',').map(v => v.trim()));
const propertyId = env.TAWK_PROPERTY_ID || '6b368a5345ca8a4326177adc';
const db = env.DATABASE_URL ? new pg.Pool({ connectionString: env.DATABASE_URL, max: 4, idleTimeoutMillis: 10000, connectionTimeoutMillis: 5000 }) : null;
const authUrl = env.AUTH_ME_URL || 'https://auth.brandcollabz.in/api/v1/auth/me';
const supportUrl = env.SUPPORT_URL || 'https://brandcollabz.in/';
const chatIds = [...new Set((env.TELEGRAM_CHAT_IDS || '').split(',').map(v => v.trim()).filter(Boolean))];
const callTargets = [...new Set((env.SUPPORT_CALL_TARGETS || "").split(",").map(v => v.trim()).filter(Boolean))];
const maxDailyCalls = Math.max(0,Math.min(100,Number(env.SUPPORT_MAX_DAILY_CALLS || 10) || 0));
const maxReplyEmails = Math.max(1,Math.min(20,Math.floor(Number(env.SUPPORT_MAX_REPLY_EMAILS_PER_DAY || 5)) || 5));
const emailReady = Boolean(db && env.TAWK_API_KEY && env.TAWK_WEBHOOK_SECRET && env.RESEND_API_KEY && env.SUPPORT_FROM);
let busy = false;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const digest = text => createHash('sha256').update(text).digest('hex');
const emailHash = email => signIdentity(env.TAWK_API_KEY, email);
const json = (res, status, data) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
};
async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) throw new HttpError(413, 'Payload too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function identity(req, admin = false) {
  const token = req.headers.authorization;
  if (!token?.startsWith('Bearer ')) throw new HttpError(401, 'Sign in required');
  const response = await fetch(authUrl, { headers: { Authorization: token }, redirect: 'error', signal: AbortSignal.timeout(7000) });
  if (response.status === 401 || response.status === 403) throw new HttpError(401, 'Session expired');
  if (!response.ok) throw new HttpError(503, 'Account verification unavailable');
  const data = await response.json();
  const user = data?.user;
  if (!data?.success || !user?.id || !user?.email || !(user.isEmailVerified ?? user.emailVerified))
    throw new HttpError(403, 'Verified account required');
  const roles = Array.isArray(user.roles) ? user.roles.map(v => String(v).toUpperCase()) : [];
  if (admin && !roles.includes('ADMIN')) throw new HttpError(403, 'Admin access required');
  return { id: String(user.id), email: String(user.email).trim().toLowerCase(), name: String(user.name || user.fullName || 'Creator').slice(0, 100), onboarded: isOnboardedAccount(user) };
}
async function queueEvent(raw, eventId) {
  if (!db) throw new HttpError(503, 'Database not configured');
  const event = JSON.parse(raw.toString('utf8'));
  if (event.property?.id !== propertyId) throw new HttpError(403, 'Unknown property');
  const summary = eventSummary(event);
  if (!['chat:start','chat:end','chat:transcript_created','ticket:create'].includes(summary.type)) return;
  if (!summary.chatId) throw new HttpError(400, 'Missing conversation identifier');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query('INSERT INTO support_event(event_id,event_type,chat_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING event_id', [eventId, summary.type, summary.chatId]);
    if (!inserted.rowCount) { await client.query('COMMIT'); return; }
    async function enqueue(id, kind, destination, body) {
      await client.query('INSERT INTO support_notification(id,kind,destination,body) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [digest(id),kind,destination,body]);
    }
    if (summary.type === 'chat:start' && summary.visitorStarted && env.TELEGRAM_BOT_TOKEN) {
      for (const chatId of chatIds) await enqueue('chat:'+summary.chatId+':'+chatId,'telegram',chatId,
        'New BrandCollabz support chat from '+summary.name+'. Open your Tawk.to inbox to reply.');
    }
    if (summary.type === 'chat:start' && summary.visitorStarted && env.SUPPORT_CALLER_URL && env.SUPPORT_CALLER_SECRET && callTargets.length && maxDailyCalls) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('support-call-daily'))");
      const count = await client.query("SELECT count(*)::int AS count FROM support_notification WHERE kind='call' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=(now() AT TIME ZONE 'Asia/Kolkata')::date");
      for (const target of callTargets.slice(0,Math.max(0,maxDailyCalls-count.rows[0].count))) {
        await enqueue('call:'+summary.chatId+':'+target,'call',target,summary.chatId);
      }
    }
    if (summary.type === 'ticket:create' && env.TELEGRAM_BOT_TOKEN) {
      for (const chatId of chatIds) await enqueue('ticket:'+summary.chatId+':'+chatId,'telegram',chatId,
        'New BrandCollabz support ticket. Open your Tawk.to inbox to reply.');
    }
    if (summary.type === 'chat:transcript_created' && summary.agentReplied && summary.email && emailReady) {
      const key = emailHash(summary.email);
      const notificationId = 'reply:'+summary.chatId;
      const prior = await client.query('SELECT 1 FROM support_notification WHERE id=$1',[digest(notificationId)]);
      if (!prior.rowCount) {
        const reserved = await client.query(`UPDATE support_identity
          SET notice_count=CASE WHEN notice_day=(now() AT TIME ZONE 'Asia/Kolkata')::date THEN notice_count+1 ELSE 1 END,
              notice_day=(now() AT TIME ZONE 'Asia/Kolkata')::date
          WHERE email_hash=$1 AND onboarded_verified_at > now()-interval '30 days' AND (notice_day IS DISTINCT FROM (now() AT TIME ZONE 'Asia/Kolkata')::date OR notice_count<$2)
          RETURNING email_hash`, [key,maxReplyEmails]);
        if (reserved.rowCount) await enqueue(notificationId,'email',summary.email,
          'Hi,\n\n'+summary.firstAgentName+' has joined your support conversation to assist you. You can open the chat on '+supportUrl+' to view the response and continue the conversation.\n\nRegards,\nBrandCollabz Support');
      }
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; }
  finally { client.release(); }
}
async function dispatch() {
  if (!db || busy) return;
  busy = true;
  try {
    const { rows } = await db.query(`UPDATE support_notification SET lease_until=now()+interval '2 minutes',attempts=attempts+1
      WHERE id IN (SELECT id FROM support_notification WHERE status='PENDING' AND next_attempt_at<=now()
      AND (lease_until IS NULL OR lease_until<now()) ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING *`);
    for (const item of rows) {
      try {
        let response;
        if (item.kind === 'telegram') {
          if (!env.TELEGRAM_BOT_TOKEN) throw new Error('Telegram disabled');
          response = await fetch('https://api.telegram.org/bot'+env.TELEGRAM_BOT_TOKEN+'/sendMessage', {
            method:'POST', headers:{'Content-Type':'application/json'}, signal:AbortSignal.timeout(10000),
            body:JSON.stringify({chat_id:item.destination,text:item.body})
          });
        } else if (item.kind === 'call') {
          if (!env.SUPPORT_CALLER_URL || !env.SUPPORT_CALLER_SECRET) throw new Error('Calls disabled');
          response = await fetch(env.SUPPORT_CALLER_URL, {
            method:'POST', headers:{'X-Caller-Secret':env.SUPPORT_CALLER_SECRET,'Content-Type':'application/json'},
            signal:AbortSignal.timeout(10000),
            body:JSON.stringify({targets:[item.destination],ticketCode:item.body,reason:'New Tawk.to support chat'})
          });
        } else {
          if (!emailReady) throw new Error('Email disabled');
          const eligible = await db.query("SELECT 1 FROM support_identity WHERE email_hash=$1 AND onboarded_verified_at > now()-interval '30 days'", [emailHash(item.destination)]);
          if (!eligible.rowCount) {
            await db.query("UPDATE support_notification SET status='FAILED',destination='',body='',lease_until=NULL WHERE id=$1",[item.id]);
            continue;
          }
          response = await fetch('https://api.resend.com/emails', {
            method:'POST', headers:{Authorization:'Bearer '+env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':item.id},
            signal:AbortSignal.timeout(10000),
            body:JSON.stringify({from:env.SUPPORT_FROM,to:[item.destination],subject:'Your BrandCollabz support agent has joined',text:item.body})
          });
        }
        if (!response.ok) throw new Error('Provider rejected request');
        await db.query("UPDATE support_notification SET status='SENT',destination='',body='',lease_until=NULL WHERE id=$1",[item.id]);
      } catch {
        await db.query("UPDATE support_notification SET status=CASE WHEN attempts>=5 THEN 'FAILED' ELSE 'PENDING' END, next_attempt_at=now()+interval '5 minutes',lease_until=NULL WHERE id=$1",[item.id]);
      }
    }
  } catch { console.error('Notification dispatch unavailable'); }
  finally { busy = false; }
}
if (db) {
  await db.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
  const cleanup = async () => {
    try {
      await db.query("DELETE FROM support_notification WHERE created_at<now()-interval '30 days'; DELETE FROM support_event WHERE created_at<now()-interval '30 days'; DELETE FROM support_identity WHERE last_seen_at<now()-interval '30 days'");
    } catch { console.error('Support cleanup unavailable'); }
  };
  setInterval(dispatch, 30000).unref();
  setInterval(cleanup, 21600000).unref();
  void cleanup();
  void dispatch();
}
const server = http.createServer(async (req,res) => {
  try {
    const origin = req.headers.origin;
    if (origin && origins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('Vary','Origin');
      res.setHeader('Access-Control-Allow-Headers','Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
    }
    if (req.method==='OPTIONS') { res.writeHead(origin && origins.has(origin)?204:403); return res.end(); }
    const path = new URL(req.url,'http://localhost').pathname;
    if (req.method==='GET' && path==='/health') return json(res,200,{status:'ok',identityConfigured:Boolean(env.TAWK_API_KEY),databaseConfigured:Boolean(db),webhookConfigured:Boolean(env.TAWK_WEBHOOK_SECRET),emailConfigured:emailReady});
    if (req.method==='POST' && path==='/api/v1/support/identity') {
      const user = await identity(req);
      if (!env.TAWK_API_KEY) throw new HttpError(503,'Tawk.to identity key is not configured');
      if (db) await db.query(
        'INSERT INTO support_identity(email_hash,onboarded_verified_at) VALUES ($1,CASE WHEN $2 THEN now() ELSE NULL END) ON CONFLICT(email_hash) DO UPDATE SET last_seen_at=now(),onboarded_verified_at=EXCLUDED.onboarded_verified_at',
        [emailHash(user.email),user.onboarded]);
      return json(res,200,{userId:user.id,email:user.email,name:user.name,hash:signIdentity(env.TAWK_API_KEY,user.id)});
    }
    if (req.method==='POST' && path==='/webhooks/tawk') {
      const raw = await readBody(req);
      if (!verifyWebhook(env.TAWK_WEBHOOK_SECRET,raw,req.headers['x-tawk-signature'])) throw new HttpError(401,'Invalid webhook signature');
      const eventId = req.headers['x-hook-event-id'];
      if (typeof eventId!=='string' || !eventId || eventId.length>160) throw new HttpError(400,'Missing event ID');
      try { await queueEvent(raw,eventId); } catch (err) { if (err instanceof SyntaxError) throw new HttpError(400,'Invalid JSON'); throw err; }
      json(res,200,{received:true}); void dispatch(); return;
    }
    if (req.method==='GET' && path==='/api/v1/admin/support/summary') {
      await identity(req,true);
      const events = db ? (await db.query("SELECT event_type,count(*)::int AS count FROM support_event WHERE created_at>now()-interval '7 days' GROUP BY event_type")).rows : [];
      const notifications = db ? (await db.query("SELECT kind,status,count(*)::int AS count FROM support_notification WHERE created_at>now()-interval '7 days' GROUP BY kind,status")).rows : [];
      return json(res,200,{databaseConfigured:Boolean(db),identityConfigured:Boolean(env.TAWK_API_KEY),webhookConfigured:Boolean(env.TAWK_WEBHOOK_SECRET),telegramConfigured:Boolean(env.TELEGRAM_BOT_TOKEN && chatIds.length),emailConfigured:emailReady,callsConfigured:Boolean(env.SUPPORT_CALLER_URL && env.SUPPORT_CALLER_SECRET && callTargets.length),events,notifications});
    }
    return json(res,404,{message:'Not found'});
  } catch(err) {
    if (!res.headersSent) json(res,err.status || 503,{message:err.status ? err.message : 'Support service unavailable'});
    if (!err.status) console.error('Support request failed');
  }
});
server.listen(Number(env.PORT || 8090),'0.0.0.0',()=>console.log('Support service ready'));
