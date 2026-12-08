import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const rules = fs.readFileSync('firestore.rules', 'utf8');
const blueprint = JSON.parse(fs.readFileSync('firebase-blueprint.json', 'utf8'));

test('firestore.rules covers every collection in firebase-blueprint.json', () => {
  const paths = Object.keys(blueprint.firestore);
  for (const p of paths) {
    const colName = p.split('/').filter(Boolean)[0];
    assert.ok(
      rules.includes(`match /${colName}/{`),
      `Expected firestore.rules to contain match block for /${colName}`,
    );
  }
});

test('firestore.rules enforces Eight Pillars safety gates', () => {
  assert.ok(rules.includes("rules_version = '2';"));
  assert.ok(rules.includes('allow read, write: if false;'));
  assert.ok(rules.includes('request.auth.token.email_verified == true'));
  assert.ok(rules.includes('isValidId('));
  assert.ok(rules.includes('chansphotograper162@gmail.com'));
  assert.ok(!rules.includes('allow read, write: if true'));
  assert.ok(!rules.includes('allow read: if isSignedIn();'));
});
