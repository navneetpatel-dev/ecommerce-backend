import assert from 'node:assert/strict';
import { it } from 'node:test';
import { noteReferences } from '../notePdf.service';

it('distinguishes returns against the same invoice and omits absent RTO return IDs', () => {
  for (const returnRequestId of ['first', 'second']) {
    assert.deepEqual(noteReferences({ orderId: 'sale', returnRequestId }), [
      'Order: sale',
      `Return: ${returnRequestId}`,
    ]);
  }
  assert.deepEqual(noteReferences({ orderId: 'sale', returnRequestId: null }), ['Order: sale']);
});
