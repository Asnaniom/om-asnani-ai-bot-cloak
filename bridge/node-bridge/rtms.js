/**
 * Zoom RTMS (Real-Time Media Streams) connection.
 *
 * Uses Zoom's official @zoom/rtms SDK. The SDK owns the signaling/media
 * protocol and native event polling; this wrapper keeps the rest of the bot
 * independent from SDK details.
 *
 * Each msg_type=17 is forwarded via the onTranscript callback so the bridge
 * can append it to the same transcriptBuffer the DOM scraper feeds.
 */

const crypto = require('crypto');
const zoomRtms = require('@zoom/rtms').default;

// Zoom RTMS msg_type constants (subset we care about)
const MSG_TYPE = {
  SIGNALING_HANDSHAKE_REQUEST: 1,
  SIGNALING_HANDSHAKE_RESPONSE: 2,
  KEEPALIVE_REQUEST: 12,
  KEEPALIVE_RESPONSE: 13,
  MEDIA_DATA_TRANSCRIPT: 17,
  STREAM_STATE_UPDATE: 7,
  SESSION_STATE_UPDATE: 8,
};

class RtmsConnection {
  /**
   * @param {object} opts
   * @param {string} opts.clientId            Zoom Marketplace app Client ID
   * @param {string} opts.clientSecret        Zoom Marketplace app Client Secret
   * @param {string} opts.meetingUuid         from webhook payload
   * @param {string} [opts.webinarUuid]       from webinar webhook payload
   * @param {string} opts.streamId            from webhook payload (rtms_stream_id)
   * @param {string} opts.signalingUrl        from webhook payload (server_urls)
   * @param {(t:{speaker:string,text:string,ts:number}) => void} opts.onTranscript
   * @param {(line:string) => void} [opts.log]   optional logger; defaults to console.log
   */
  constructor(opts) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.meetingUuid = opts.meetingUuid;
    this.webinarUuid = opts.webinarUuid;
    this.streamId = opts.streamId;
    this.signalingUrl = opts.signalingUrl;
    this.onTranscript = opts.onTranscript;
    this.log = opts.log || ((...a) => console.log('[rtms]', ...a));
    this._client = null;
    this._closed = false;
  }

  start() {
    if (this._client) return true;
    const client = new zoomRtms.Client();
    this._client = client;
    client.onTranscriptData((data, _size, timestamp, metadata = {}) => {
      if (this._closed) return;
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8').trim()
        : String(data || '').trim();
      if (!text) return;
      this.onTranscript({
        speaker: metadata.userName || metadata.user_name || '',
        text,
        ts: Number(timestamp) || Date.now(),
      });
    });
    client.onLeave((reason) => this.log('left stream', reason));
    const isWebinar = Boolean(this.webinarUuid);
    const joined = client.join({
      ...(isWebinar
        ? { webinar_uuid: this.webinarUuid }
        : { meeting_uuid: this.meetingUuid }),
      rtms_stream_id: this.streamId,
      server_urls: this.signalingUrl,
      client: this.clientId,
      secret: this.clientSecret,
    });
    if (!joined) {
      this._client = null;
      throw new Error('Zoom RTMS SDK could not join the transcript stream');
    }
    this.log('connected with official SDK', isWebinar ? this.webinarUuid : this.meetingUuid);
    return true;
  }

  stop() {
    this._closed = true;
    try { this._client && this._client.leave(); } catch {}
    this._client = null;
  }
}

/**
 * Verify Zoom webhook signature.
 * Format: signature header is "v0=<hex>", computed as
 *   HMAC-SHA256(`v0:${timestamp}:${rawBody}`, secret)
 *
 * @param {object} req — Express request
 * @param {string} secretToken
 * @returns {boolean}
 */
function verifyWebhookSignature(req, secretToken) {
  const sigHeader = req.headers['x-zm-signature'];
  const ts = req.headers['x-zm-request-timestamp'];
  if (!sigHeader || !ts) return false;
  // Zoom signs the exact request bytes. Both manager and bridge preserve
  // them via express.json({ verify }), avoiding failures caused by parsing
  // and re-serializing a payload with different whitespace/key ordering.
  const rawBody = req.rawBody
    ? Buffer.from(req.rawBody).toString('utf8')
    : JSON.stringify(req.body);
  const message = `v0:${ts}:${rawBody}`;
  const hash = crypto
    .createHmac('sha256', secretToken)
    .update(message)
    .digest('hex');
  const expected = `v0=${hash}`;
  // Constant-time compare
  if (sigHeader.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sigHeader), Buffer.from(expected));
}

/**
 * Produce the response body for a Zoom endpoint.url_validation challenge.
 *
 * @param {string} plainToken
 * @param {string} secretToken
 * @returns {{plainToken:string, encryptedToken:string}}
 */
function buildUrlValidationResponse(plainToken, secretToken) {
  const encryptedToken = crypto
    .createHmac('sha256', secretToken)
    .update(plainToken)
    .digest('hex');
  return { plainToken, encryptedToken };
}

module.exports = {
  RtmsConnection,
  verifyWebhookSignature,
  buildUrlValidationResponse,
  MSG_TYPE,
};
