import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { REDACTED, sanitizeAuditMetadata } from '../auditSanitize';

describe('audit details never keep contact details', () => {
  it('masks emails and phones, and removes addresses, wherever they are nested', () => {
    const out = sanitizeAuditMetadata({ userId: 'u1', email: 'ravi.kumar@example.com', before: { phone: '+919876543210', line1: '12 Street' }, list: [{ targetEmail: 'a@b.com' }] }, 'User') as Record<string, any>;
    assert.equal(out.userId, 'u1');
    assert.ok(!JSON.stringify(out).includes('ravi.kumar'));
    assert.ok(!JSON.stringify(out).includes('9876543210'));
    assert.equal(out.before.line1, REDACTED);
    assert.ok(!JSON.stringify(out.list).includes('a@b.com'));
    assert.match(out.email, /^r•••@example\.com$/);
  });

  it('removes a person\'s name on a user record but keeps a product or category name', () => {
    assert.equal((sanitizeAuditMetadata({ name: 'Asha Rao' }, 'User') as any).name, REDACTED);
    assert.equal((sanitizeAuditMetadata({ name: 'Blue Kettle' }, 'Product') as any).name, 'Blue Kettle');
  });

  it('never fails on odd input and leaves numbers, booleans and nulls alone', () => {
    assert.deepEqual(sanitizeAuditMetadata(undefined, 'User'), {});
    assert.deepEqual(sanitizeAuditMetadata({ n: 1, ok: true, nothing: null, email: null }, 'User'), { n: 1, ok: true, nothing: null, email: REDACTED });
  });
});
