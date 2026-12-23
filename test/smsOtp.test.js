/**
 * Sign-in codes by WhatsApp and SMS, against a real MongoDB. No message is sent:
 * WhatsApp and Fast2SMS are replaced by stand-ins.
 * Runs only when PARTNER_TEST_MONGO_URI points at a throwaway database.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const MONGO = process.env.PARTNER_TEST_MONGO_URI;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'test-refresh-secret';

test('codes go out on WhatsApp or SMS and sign the customer in', { skip: !MONGO && 'set PARTNER_TEST_MONGO_URI to run' }, async (t) => {
  const mongoose = require('mongoose');
  const express = require('express');
  const routes = require('../src/routes');
  const { errorHandler } = require('../src/middleware/errorHandler');
  await mongoose.connect(MONGO);
  await mongoose.connection.db.dropDatabase();

  const app = express();
  app.use(express.json());
  app.use('/api/v1', routes);
  app.use(errorHandler);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const realFetch = global.fetch;
  const sent = [];
  let whatsAppWorks = true;
  let smsWorks = true;
  global.fetch = async (url, options) => {
    if (String(url).startsWith(base)) return realFetch(url, options);
    const body = JSON.parse(options.body);
    if (String(url).includes('fast2sms.com')) {
      sent.push({ on: 'sms', to: body.numbers, code: body.variables_values, body, headers: options.headers });
      return { ok: smsWorks, status: smsWorks ? 200 : 400, json: async () => ({ return: smsWorks, status_code: 424 }) };
    }
    sent.push({ on: 'whatsapp', to: body.to, code: body.template.components[0].parameters[0].text });
    return { ok: whatsAppWorks, status: whatsAppWorks ? 200 : 400, json: async () => ({}) };
  };
  Object.assign(process.env, { WHATSAPP_ACCESS_TOKEN: 't', WHATSAPP_PHONE_NUMBER_ID: '1', WHATSAPP_OTP_TEMPLATE_NAME: 'code' });
  ['FAST2SMS_API_KEY', 'FAST2SMS_SENDER_ID', 'FAST2SMS_OTP_TEMPLATE_ID'].forEach((k) => delete process.env[k]);
  t.after(async () => {
    global.fetch = realFetch;
    server.close();
    await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  const post = async (path, body) => {
    const r = await global.fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const last = () => sent[sent.length - 1];

  // SMS not switched on: the app is told so (501) and nothing is sent.
  assert.equal((await post('/auth/sms/send-otp', { phone: '+919876543210' })).status, 501);
  whatsAppWorks = false;
  assert.equal((await post('/auth/whatsapp/send-otp', { phone: '+919876543210', whatsappConsent: true })).status, 503);
  whatsAppWorks = true;
  sent.length = 0;
  Object.assign(process.env, { FAST2SMS_API_KEY: 'key', FAST2SMS_SENDER_ID: 'MACAWB', FAST2SMS_OTP_TEMPLATE_ID: '10001' });

  // WhatsApp first; SMS can be asked for at once; only the newest code works.
  let r = await post('/auth/whatsapp/send-otp', { phone: '+919876543210', whatsappConsent: true });
  assert.equal(r.body.data.channel, 'whatsapp');
  assert.equal(r.body.data.smsAvailable, true);
  const old = last().code;
  r = await post('/auth/sms/send-otp', { phone: '+919876543210' });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.channel, 'sms');
  assert.equal(last().to, '9876543210');
  assert.equal(last().headers.authorization, 'key');
  assert.deepEqual([last().body.route, last().body.sender_id, last().body.message], ['dlt', 'MACAWB', '10001']);
  assert.equal((await post('/auth/sms/send-otp', { phone: '+919876543210' })).status, 429);
  if (old !== last().code) assert.equal((await post('/auth/whatsapp/verify-otp', { phone: '+919876543210', otp: old })).status, 400);
  r = await post('/auth/whatsapp/verify-otp', { phone: '+919876543210', otp: last().code });
  assert.equal(r.status, 200);
  assert.ok(r.body.data.tokens.accessToken);

  // WhatsApp refuses the number: the code goes by SMS without being asked.
  whatsAppWorks = false;
  r = await post('/auth/whatsapp/send-otp', { phone: '+919876500000', whatsappConsent: true });
  assert.equal(r.body.data.channel, 'sms');
  assert.equal(last().on, 'sms');
  assert.equal((await post('/auth/whatsapp/verify-otp', { phone: '+919876500000', otp: last().code })).status, 200);

  // Same for the Partner App.
  r = await post('/partner-applications/otp/send', { phone: '+919876511111', channel: 'sms' });
  assert.equal(r.body.data.channel, 'sms');
  assert.equal((await post('/partner-applications/otp/verify', { phone: '+919876511111', otp: last().code })).status, 200);

  // Both refuse, a number outside India, and too many codes in an hour.
  smsWorks = false;
  assert.equal((await post('/auth/sms/send-otp', { phone: '+919876522222' })).status, 503);
  smsWorks = true;
  assert.equal((await post('/auth/sms/send-otp', { phone: '+14155550123' })).status, 400);
  whatsAppWorks = true;
  const statuses = [];
  for (let i = 0; i < 7; i += 1) {
    statuses.push((await post(i % 2 ? '/auth/sms/send-otp' : '/auth/whatsapp/send-otp', { phone: '+919876533333', whatsappConsent: true })).status);
  }
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 429]);
});
