#!/usr/bin/env node
/**
 * Outbound AI-voice dialer extension for voice-bridge.js.
 *
 * Reuses the production bridge (Twilio + OpenAI Realtime) already in
 * voice-bridge.js. This module adds the *campaign* surface the contact-center
 * world expects: a lead hopper, adaptive pacing, AMD (machine detection), and
 * per-call outcome logging. No new telephony stack, just orchestration on top
 * of the existing outbound-call path.
 *
 * The bridge's buildOutboundCallParams already supports:
 *   - machineDetection (AMD): "Enable" | "DetectMessageEnd"
 *   - statusCallback events: initiated | ringing | answered | completed
 *   - streaming the live call to the OpenAI Realtime voice agent
 *
 * This file is the dialer control plane. Run:
 *   node dialer-campaign.js --campaign ./campaigns/leadwaves.json
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Import the real bridge wiring (no duplication of telephony logic).
const bridge = require('./voice-bridge.js');
const {
  buildOutboundCallParams,
  twilioClient,
  defaultFromNumber,
} = bridge;

// ---- Campaign config ----------------------------------------------------

function loadCampaign(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return {
    name: raw.name || path.basename(file, '.json'),
    // adaptive pacing: start here, back off when AMD says machine / no-answer
    callsPerMinute: raw.callsPerMinute || 3,
    maxConcurrent: raw.maxConcurrent || 5,
    machineDetection: raw.machineDetection || 'Enable',
    record: raw.record !== false,
    leads: Array.isArray(raw.leads) ? raw.leads : [],
    // RAG / script hook: which voice-agent script to bridge each call to
    screeningUrl: raw.screeningUrl || '',
  };
}

// ---- Lead hopper --------------------------------------------------------

class LeadHopper {
  constructor(leads) {
    // pending leads, FIFO; index for O(1) cursor
    this.pending = leads.slice();
    this.cursor = 0;
  }
  next() {
    while (this.cursor < this.pending.length) {
      const lead = this.pending[this.cursor];
      this.cursor++;
      if (lead && !lead.done && lead.phone) return lead;
    }
    return null;
  }
  hasMore() {
    return this.cursor < this.pending.length;
  }
}

// ---- Outcome log (in-memory; swap for Postgres/ClickHouse later) --------

const outcomes = [];
function logOutcome(callSid, lead, status, detail) {
  const row = {
    callSid,
    lead: lead.phone,
    name: lead.name || null,
    status, // 'human' | 'machine' | 'no-answer' | 'busy' | 'failed'
    detail: detail || null,
    ts: new Date().toISOString(),
  };
  outcomes.push(row);
  console.log(`[dialer] ${row.status.toUpperCase()} ${row.lead} (${row.callSid})`);
  return row;
}

// ---- Status callback handler (mirrors bridge's statusCallback events) ----

function handleStatusCallback(body) {
  const { CallSid, CallStatus, AnsweredBy, To } = body || {};
  if (!CallSid) return null;
  if (CallStatus === 'completed') {
    const status = AnsweredBy === 'machine_start' || AnsweredBy === 'machine_end'
      ? 'machine'
      : (AnsweredBy === 'human' ? 'human' : 'no-answer');
    return logOutcome(CallSid, { phone: To }, status, { AnsweredBy });
  } else if (CallStatus === 'no-answer' || CallStatus === 'busy' || CallStatus === 'failed') {
    return logOutcome(CallSid, { phone: To }, CallStatus, null);
  }
  return null;
}

// ---- Dialer loop --------------------------------------------------------

async function runCampaign(campaign) {
  const hopper = new LeadHopper(campaign.leads);
  let active = 0;
  const intervalMs = Math.max(1000, Math.round(60000 / campaign.callsPerMinute));

  return new Promise((resolve) => {
    const timer = setInterval(async () => {
      if (!hopper.hasMore()) {
        if (active === 0) {
          clearInterval(timer);
          resolve(outcomes);
        }
        return;
      }
      if (active >= campaign.maxConcurrent) return;

      const lead = hopper.next();
      if (!lead) return;
      active++;

      const params = buildOutboundCallParams({
        to: lead.phone,
        from: defaultFromNumber,
        prospectName: lead.name,
        screeningUrl: campaign.screeningUrl,
        machineDetection: campaign.machineDetection,
        record: campaign.record,
        // bridge answers -> stream to the realtime voice agent
        statusCallback: campaign.statusCallback || '',
      });

      try {
        const call = await twilioClient.calls.create(params);
        lead.done = true;
        console.log(`[dialer] PLACED ${lead.phone} -> ${call.sid}`);
      } catch (err) {
        active--;
        logOutcome(null, lead, 'failed', { error: err.message });
      } finally {
        // rough concurrency decrement on completion is handled by status cb;
        // this just frees the slot shortly after placement
        setTimeout(() => { active--; }, 15000);
      }
    }, intervalMs);
  });
}

// ---- CLI ---------------------------------------------------------------

if (require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--campaign='));
  if (!arg) {
    console.error('Usage: node dialer-campaign.js --campaign=./campaigns/x.json');
    process.exit(1);
  }
  const file = arg.split('=')[1];
  const campaign = loadCampaign(file);
  console.log(`[dialer] starting campaign "${campaign.name}" with ${campaign.leads.length} leads @ ${campaign.callsPerMinute}/min`);
  runCampaign(campaign).then((rows) => {
    console.log(`[dialer] DONE. ${rows.length} outcomes:`);
    const counts = rows.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
    console.log(counts);
    process.exit(0);
  });
}

module.exports = { LeadHopper, loadCampaign, runCampaign, handleStatusCallback, buildOutboundCallParams };
