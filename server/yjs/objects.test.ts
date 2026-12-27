import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardObject } from '../../shared/types.ts';
import { normalizeBoardObjectInput, serializeBoardObject } from './helpers.ts';

test('normalizes evaluator w/h fields into canonical Yjs dimensions', () => {
  const normalized = normalizeBoardObjectInput({ type: 'sticky', x: 12, y: 34, w: 240, h: 120, text: 'Idea' });

  assert.equal(normalized.width, 240);
  assert.equal(normalized.height, 120);
  assert.equal('w' in normalized, false);
  assert.equal('h' in normalized, false);
});

test('canonical width and height take precedence over aliases', () => {
  const normalized = normalizeBoardObjectInput({ width: 300, height: 150, w: 240, h: 120 });

  assert.equal(normalized.width, 300);
  assert.equal(normalized.height, 150);
});

test('serializes API dimensions while preserving canonical fields', () => {
  const boardObject = {
    id: 'obj_test',
    type: 'sticky',
    x: 10,
    y: 20,
    width: 240,
    height: 120,
    text: 'Idea',
  } satisfies BoardObject;
  const serialized = serializeBoardObject(boardObject);

  assert.deepEqual(serialized, { ...boardObject, w: 240, h: 120 });
});
