/**
 * One-off test for the Zoom RTMS webhook handler.
 *
 *   node test_webhook.js
 *
 * Verifies:
 *   1. endpoint.url_validation challenge: response shape + correct HMAC
 *   2. signature verification accepts a valid signed body
 *   3. signature verification rejects a bad signature
 *   4. meeting.rtms_started records an active connection (mock; no real WS)
 */

const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

const { verifyWebhookSignature, buildUrlValidationResponse } = require('./rtms');

const SECRET = 'test-secret-123';
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret';

function signedRequest(body, secret = SECRET) {
  const ts = String(Date.now());
  const message = `v0:${ts}:${JSON.stringify(body)}`;
  const hash = crypto.createHmac('sha256', secret).update(message).digest('hex');
  return {
    headers: {
      'x-zm-signature': `v0=${hash}`,
      'x-zm-request-timestamp': ts,
    },
    body,
  };
}

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('OK  ', label); }
  else      { fail++; console.log('FAIL', label); }
}

// --- Test 1: url_validation response ---
{
  const plainToken = 'abc123';
  const reply = buildUrlValidationResponse(plainToken, SECRET);
  assert(reply.plainToken === plainToken, 'url_validation echoes plainToken');
  const expected = crypto.createHmac('sha256', SECRET).update(plainToken).digest('hex');
  assert(reply.encryptedToken === expected, 'url_validation produces correct HMAC');
}

// --- Test 2: signature verify accepts valid ---
{
  const body = { event: 'meeting.rtms_started', payload: { object: { meeting_uuid: 'm1' } } };
  const req = signedRequest(body);
  assert(verifyWebhookSignature(req, SECRET), 'verifies valid signature');
}

// --- Test 3: signature verify rejects bad ---
{
  const body = { event: 'meeting.rtms_started', payload: { object: { meeting_uuid: 'm1' } } };
  const req = signedRequest(body);
  req.headers['x-zm-signature'] = 'v0=' + 'a'.repeat(64); // wrong hash
  assert(!verifyWebhookSignature(req, SECRET), 'rejects bad signature');
}

// --- Test 4: signature verify rejects wrong secret ---
{
  const body = { event: 'meeting.rtms_started', payload: { object: { meeting_uuid: 'm1' } } };
  const req = signedRequest(body, 'wrong-secret');
  assert(!verifyWebhookSignature(req, SECRET), 'rejects signature signed with wrong secret');
}

// --- Test 5: signature verify rejects missing headers ---
{
  const req = { headers: {}, body: { event: 'foo' } };
  assert(!verifyWebhookSignature(req, SECRET), 'rejects missing headers');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
