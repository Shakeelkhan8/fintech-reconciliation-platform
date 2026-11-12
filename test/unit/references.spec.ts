import { splitReferences } from '../../src/matching/references.js';

describe('splitReferences', () => {
  it.each([
    ['ORD-A / ORD-B', ['ORD-A', 'ORD-B']],
    ['ORD-A,ORD-B , ORD-C', ['ORD-A', 'ORD-B', 'ORD-C']],
    ['ORD-A + ORD-A', ['ORD-A']],
    ['ORD-A', ['ORD-A']],
    ['ORD/2026/7', ['ORD', '2026', '7']],
  ])('%j -> %j', (input, expected) => {
    expect(splitReferences(input)).toEqual(expected);
  });
});
