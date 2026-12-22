const test = require('node:test');
const assert = require('node:assert/strict');
const { stageOf } = require('../src/services/bookingCancel');

const cfg = { feePaise: 1000, freeMinutes: 2 };
const now = Date.parse('2026-12-22T10:00:00Z');
const home = (extra) => ({ serviceMode: 'home', bookingType: 'scheduled', status: 'confirmed', ...extra });

test('free before the professional sets off', () => {
  assert.equal(stageOf(home({ status: 'pending' }), cfg, now), 'free');
  assert.equal(stageOf(home(), cfg, now), 'free');
});

test('instant bookings stay free for the first minutes after acceptance', () => {
  const accepted = (min) => home({ bookingType: 'instant', acceptedAt: new Date(now - min * 60000) });
  assert.equal(stageOf(accepted(1), cfg, now), 'free');
  assert.equal(stageOf(accepted(3), cfg, now), 'fee');
});

test('a fee once on the way or at the door', () => {
  assert.equal(stageOf(home({ status: 'in-progress' }), cfg, now), 'fee');
  assert.equal(stageOf(home({ status: 'in_progress' }), cfg, now), 'fee');
  assert.equal(stageOf(home({ status: 'reached' }), cfg, now), 'fee');
});

test('closed once the appointment starts, done when finished', () => {
  assert.equal(stageOf(home({ status: 'reached', serviceStartedAt: new Date(now) }), cfg, now), 'closed');
  assert.equal(stageOf(home({ status: 'completed' }), cfg, now), 'done');
  assert.equal(stageOf(home({ status: 'cancelled' }), cfg, now), 'done');
});

test('salon bookings have no trip, so no fee', () => {
  assert.equal(stageOf({ serviceMode: 'salon', status: 'confirmed' }, cfg, now), 'free');
  assert.equal(stageOf({ serviceMode: 'salon', status: 'in-progress' }, cfg, now), 'closed');
});
