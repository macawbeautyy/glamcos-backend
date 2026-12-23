/**
 * Sign-in codes by SMS, through Fast2SMS and our own registered (DLT) sender.
 * India only: the sender ID and template are registered with Indian operators.
 */
const settings = () => ({
  key: process.env.FAST2SMS_API_KEY,
  sender: process.env.FAST2SMS_SENDER_ID,
  // The short Message ID in Fast2SMS's DLT Manager, not the 19-digit DLT number.
  template: process.env.FAST2SMS_OTP_TEMPLATE_ID,
});

const isSmsOtpConfigured = () => Object.values(settings()).every(Boolean);
const canSmsOtp = (phone) => /^\+91[6-9]\d{9}$/.test(phone);

async function sendSmsOtp(phone, code) {
  const { key, sender, template } = settings();
  let response;
  let body = {};
  try {
    response = await fetch('https://www.fast2sms.com/dev/bulkV2', {
      method: 'POST',
      headers: { authorization: key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        route: 'dlt',
        sender_id: sender,
        message: template,
        variables_values: code,
        numbers: phone.replace(/^\+91/, ''),
      }),
      signal: AbortSignal.timeout(10000),
    });
    body = await response.json().catch(() => ({}));
  } catch (error) {
    console.error('[SMS OTP] Request failed:', error?.message || error);
    throw new Error('We could not send an SMS right now. Please try again.');
  }
  if (!response.ok || body.return !== true) {
    console.error(`[SMS OTP] Fast2SMS refused the message: HTTP ${response.status}, code ${body.status_code || 'none'}`);
    throw new Error('We could not send an SMS right now. Please try again.');
  }
}

module.exports = { isSmsOtpConfigured, canSmsOtp, sendSmsOtp };
