import test from 'node:test';
import assert from 'node:assert/strict';
import { logTwilioVoiceAlerts, summarizeAlertText } from '../services/twilioVoiceAlertsReport.js';

test('texte d’alerte : décodé, numéros masqués', () => {
  assert.equal(summarizeAlertText('Msg=Push+failed&To=%2B33623984708'), 'Msg=Push failed&To=••08');
});

test('lecture seule : alertes et appels client résumés, aucune écriture', async () => {
  const lines = [];
  const twilioClient = {
    monitor: { v1: { alerts: { list: async () => [{ errorCode: '52134', logLevel: 'error', dateCreated: '2026-12-01T15:48:11Z', resourceSid: 'CA1234567890', alertText: 'Push+failed' }] } } },
    calls: { list: async () => [{ to: 'client:abcd1234', status: 'no-answer', duration: 0, startTime: '2026-12-01T15:48:11Z', sid: 'CAaaaa1111', parentCallSid: 'CAbbbb2222' }, { to: '+33600000000', status: 'completed' }] },
  };
  await logTwilioVoiceAlerts({ twilioClient, now: new Date('2026-12-01T16:00:00Z'), log: (l) => lines.push(l) });
  const text = lines.join('\n');
  assert.match(text, /alertes 48 h : 1 \{"52134":1\}/);
  assert.match(text, /appels vers une identité client \(6 h\) : 1/);
  assert.match(text, /statut=no-answer/);
});
