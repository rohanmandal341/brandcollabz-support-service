import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWebhook, signIdentity, eventSummary, isOnboardedAccount } from './integration.js';

test('signature verification rejects tampering', () => {
  const raw = Buffer.from('{"event":"chat:start"}');
  const sig = createHmac('sha1','secret').update(raw).digest('hex');
  assert.equal(verifyWebhook('secret',raw,sig),true);
  assert.equal(verifyWebhook('other',raw,sig),false);
  assert.equal(verifyWebhook('secret',Buffer.from('{}'),sig),false);
});
test('identity HMAC uses the exact user ID', () => {
  assert.equal(signIdentity('key','user'),createHmac('sha256','key').update('user').digest('hex'));
});
test('transcript only records a reply when an agent sent a message', () => {
  const chat = { id:'id', visitor:{email:'USER@example.com'}, messages:[{sender:{t:'s'},type:'msg',msg:'Bot'}] };
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).agentReplied,false);
  chat.messages.push({sender:{t:'a',n:'Rohan'},type:'msg',msg:'Hello'});
  chat.messages.push({sender:{t:'a',n:'Aditya'},type:'msg',msg:'How can I help?'});
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).firstAgentName,'Rohan');
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).agentReplied,true);
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).email,'user@example.com');
});

test('guest transcript includes a valid recipient only after actual agent reply', () => {
  const chat = {id:'guest-chat', visitor:{email:' Guest@example.com '}, messages:[]};
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).agentReplied,false);
  chat.messages.push({sender:{t:'a',n:'Support'},type:'msg',msg:'Welcome'});
  const summary = eventSummary({event:'chat:transcript_created',chat});
  assert.equal(summary.email,'guest@example.com');
  assert.equal(summary.agentReplied,true);
  chat.visitor.email = 'invalid-address';
  assert.equal(eventSummary({event:'chat:transcript_created',chat}).email,'');
});

test('only verified onboarded accounts qualify for reply notices', () => {
  assert.equal(isOnboardedAccount({isEmailVerified:true,onboardingComplete:true}),true);
  assert.equal(isOnboardedAccount({emailVerified:true,profileCompleted:true}),true);
  assert.equal(isOnboardedAccount({isEmailVerified:true,onboardingComplete:false}),false);
  assert.equal(isOnboardedAccount({isEmailVerified:false,onboardingComplete:true}),false);
  assert.equal(isOnboardedAccount({emailVerified:true}),false);
  assert.equal(isOnboardedAccount({}),false);
});