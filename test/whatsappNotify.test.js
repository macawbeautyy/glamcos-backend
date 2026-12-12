const test = require('node:test');
const assert = require('node:assert/strict');

const { sendWhatsAppOtp } = require('../src/services/whatsappNotify');

test('sends the OTP in both authentication template body and copy-code button', async (t) => {
  const env = {
    WHATSAPP_ACCESS_TOKEN: process.env.WHATSAPP_ACCESS_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: process.env.WHATSAPP_PHONE_NUMBER_ID,
    WHATSAPP_OTP_TEMPLATE_NAME: process.env.WHATSAPP_OTP_TEMPLATE_NAME,
    WHATSAPP_OTP_TEMPLATE_LANGUAGE: process.env.WHATSAPP_OTP_TEMPLATE_LANGUAGE,
  };
  const originalFetch = global.fetch;
  let request;

  process.env.WHATSAPP_ACCESS_TOKEN = 'test-token';
  process.env.WHATSAPP_PHONE_NUMBER_ID = '123456';
  process.env.WHATSAPP_OTP_TEMPLATE_NAME = 'verification_code';
  process.env.WHATSAPP_OTP_TEMPLATE_LANGUAGE = 'en_US';
  global.fetch = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return { ok: true };
  };

  t.after(() => {
    Object.entries(env).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    global.fetch = originalFetch;
  });

  await sendWhatsAppOtp('+919876543210', '012345');

  assert.equal(request.body.to, '919876543210');
  assert.equal(request.body.template.language.code, 'en_US');
  assert.deepEqual(request.body.template.components, [
    { type: 'body', parameters: [{ type: 'text', text: '012345' }] },
    {
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: '012345' }],
    },
  ]);
});
