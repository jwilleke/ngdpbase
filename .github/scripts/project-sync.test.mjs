// node --test .github/scripts/project-sync.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desiredPriority, desiredStatus } from './project-sync.mjs';

test('priority: the highest P-label, or empty', () => {
  assert.equal(desiredPriority(['bug', 'P2']), 'P2');
  assert.equal(desiredPriority(['P2', 'P0']), 'P0');
  assert.equal(desiredPriority(['enhancement']), null);
});

test('status: closed is Done whatever the labels', () => {
  assert.equal(desiredStatus(['blocked', 'P0'], 'CLOSED'), 'Done');
});

test('status: each state label maps to its column', () => {
  assert.equal(desiredStatus(['in-progress'], 'OPEN'), 'In Progress');
  assert.equal(desiredStatus(['needs-answer'], 'OPEN'), 'Needs Answer');
  assert.equal(desiredStatus(['needs-verify'], 'OPEN'), 'Verify');
  assert.equal(desiredStatus(['blocked'], 'OPEN'), 'Blocked');
  assert.equal(desiredStatus(['deferred'], 'OPEN'), 'Deferred');
});

test('status: no state label is Todo', () => {
  assert.equal(desiredStatus(['P1', 'bug'], 'OPEN'), 'Todo');
});

test('status: deferred wins over another state label', () => {
  assert.equal(desiredStatus(['in-progress', 'deferred'], 'OPEN'), 'Deferred');
});
