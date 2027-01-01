import { createHmac, timingSafeEqual } from 'node:crypto';

export function signIdentity(key, id) {
  return createHmac('sha256', key).update(id).digest('hex');
}

export function verifyWebhook(secret, raw, signature) {
  if (!secret || typeof signature !== 'string' || !/^[a-f0-9]{40}$/i.test(signature)) return false;
  const expected = createHmac('sha1', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

export function isOnboardedAccount(user) {
  return (user?.isEmailVerified ?? user?.emailVerified) === true &&
    (user?.onboardingComplete ?? user?.profileCompleted) === true;
}

export function eventSummary(event) {
  const chat = event.chat || {};
  const visitor = chat.visitor || event.visitor || {};
  const messages = Array.isArray(chat.messages) ? chat.messages : [];
  const firstAgent = messages.find(m => m.sender?.t === 'a' && m.type === 'msg' && typeof m.msg === 'string' && m.msg.trim());
  const email = typeof visitor.email === 'string' ? visitor.email.trim().toLowerCase() : '';
  return {
    type: event.event,
    chatId: String(event.chatId || chat.id || event.ticketId || event.ticket?.id || '').slice(0, 160),
    name: String(visitor.name || 'Visitor').slice(0, 100),
    email: email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '',
    agentReplied: Boolean(firstAgent),
    firstAgentName: firstAgent ? String(firstAgent.sender.n || "A BrandCollabz support agent").replace(/[\r\n\t]+/g, " ").trim().slice(0, 100) || "A BrandCollabz support agent" : null,
    visitorStarted: event.message?.sender?.type === 'visitor',
  };
}
