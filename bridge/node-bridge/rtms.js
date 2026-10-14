/**
 * Zoom RTMS (Real-Time Media Streams) connection.
 *
 * Two-WebSocket flow per Zoom's docs:
 *   1) Connect to the signaling URL from the meeting.rtms_started webhook.
 *   2) Send msg_type=1 with HMAC-SHA256(`${clientId},${meetingUuid},${streamId}`, clientSecret).
 *   3) Receive msg_type=2 with the media server URL.
 *   4) Connect to the media URL with the same auth handshake.
 *   5) Receive msg_type=17 transcript chunks ({ user_id, user_name, timestamp, content }).
 *
 * Each msg_type=17 is forwarded via the onTranscript callback so the bridge
 * can append it to the same transcriptBuffer the DOM scraper feeds.
 */

const crypto = require('crypto');
const WebSocket = require('ws');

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
   * @param {string} opts.streamId            from webhook payload (rtms_stream_id)
   * @param {string} opts.signalingUrl        from webhook payload (server_urls)
   * @param {(t:{speaker:string,text:string,ts:number}) => void} opts.onTranscript
   * @param {(line:string) => void} [opts.log]   optional logger; defaults to console.log
   */
  constructor(opts) {
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.meetingUuid = opts.meetingUuid;
    this.streamId = opts.streamId;
    this.signalingUrl = opts.signalingUrl;
    this.onTranscript = opts.onTranscript;
    this.log = opts.log || ((...a) => console.log('[rtms]', ...a));
    this._signalingWs = null;
    this._mediaWs = null;
    this._kaTimer = null;
    this._closed = false;
  }

  _signature() {
    const message = `${this.clientId},${this.meetingUuid},${this.streamId}`;
    return crypto
      .createHmac('sha256', this.clientSecret)
      .update(message)
      .digest('hex');
  }

  _handshake() {
    return JSON.stringify({
      msg_type: MSG_TYPE.SIGNALING_HANDSHAKE_REQUEST,
      protocol_version: 1,
      meeting_uuid: this.meetingUuid,
      rtms_stream_id: this.streamId,
      sequence: Math.floor(Math.random() * 1e9),
      signature: this._signature(),
    });
  }

  start() {
    this.log('connecting to signaling', this.signalingUrl);
    const ws = new WebSocket(this.signalingUrl);
    this._signalingWs = ws;

    ws.on('open', () => {
      this.log('signaling open → sending handshake');
      ws.send(this._handshake());
    });

    ws.on('message', (data) => {
      let evt;
      try {
        evt = JSON.parse(data.toString());
      } catch (e) {
        this.log('signaling: bad json', e.message);
        return;
      }
      if (evt.msg_type === MSG_TYPE.SIGNALING_HANDSHAKE_RESPONSE) {
        if (evt.status_code !== 0) {
          this.log('signaling handshake failed', evt);
          this.stop();
          return;
        }
        const mediaUrl =
          evt.media_server &&
          evt.media_server.server_urls &&
          (evt.media_server.server_urls.all ||
            evt.media_server.server_urls.transcript);
        if (!mediaUrl) {
          this.log('no media url in signaling response', evt);
          this.stop();
          return;
        }
        this._connectMedia(mediaUrl);
      } else if (evt.msg_type === MSG_TYPE.KEEPALIVE_REQUEST) {
        ws.send(JSON.stringify({ msg_type: MSG_TYPE.KEEPALIVE_RESPONSE, timestamp: Date.now() }));
      }
    });

    ws.on('error', (err) => this.log('signaling error', err.message));
    ws.on('close', (code) => this.log('signaling closed', code));
  }

  _connectMedia(url) {
    this.log('connecting to media', url);
    const ws = new WebSocket(url);
    this._mediaWs = ws;

    ws.on('open', () => {
      this.log('media open → sending handshake');
      ws.send(this._handshake());
    });

    ws.on('message', (data) => {
      let evt;
      try {
        evt = JSON.parse(data.toString());
      } catch (e) {
        // Some streams may push binary; skip those
        return;
      }
      if (evt.msg_type === MSG_TYPE.MEDIA_DATA_TRANSCRIPT) {
        const item = {
          speaker: evt.user_name || '',
          text: (evt.content || '').toString().trim(),
          ts: evt.timestamp ? Number(evt.timestamp) : Date.now(),
        };
        if (item.text) {
          this.onTranscript(item);
        }
      } else if (evt.msg_type === MSG_TYPE.KEEPALIVE_REQUEST) {
        ws.send(JSON.stringify({ msg_type: MSG_TYPE.KEEPALIVE_RESPONSE, timestamp: Date.now() }));
      } else if (evt.msg_type === MSG_TYPE.STREAM_STATE_UPDATE || evt.msg_type === MSG_TYPE.SESSION_STATE_UPDATE) {
        this.log('state update', evt.msg_type, evt.state || '');
      }
    });

    ws.on('error', (err) => this.log('media error', err.message));
    ws.on('close', (code) => this.log('media closed', code));
  }

  stop() {
    this._closed = true;
    if (this._kaTimer) clearInterval(this._kaTimer);
    try { this._signalingWs && this._signalingWs.close(); } catch {}
    try { this._mediaWs && this._mediaWs.close(); } catch {}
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
  // req.body is already parsed JSON if express.json() ran. Zoom signs the
  // stringified body, so we need the canonical JSON.stringify(req.body).
  const message = `v0:${ts}:${JSON.stringify(req.body)}`;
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
