import { recordToJson } from './record-json';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('recordToJson', () => {
  test('keeps what JSON can hold', () => {
    expect(
      recordToJson({
        id: { S: 'order-1' },
        total: { N: '12.5' },
        debt: { N: '-3' },
        paid: { BOOL: true },
        note: { NULL: true },
        tags: { SS: ['a', 'b'] },
        lines: { L: [{ M: { amount: { N: '2' } } }] },
      }),
    ).toEqual({
      id: 'order-1',
      total: 12.5,
      debt: -3,
      paid: true,
      note: null,
      tags: ['a', 'b'],
      lines: [{ amount: 2 }],
    });
  });

  test.each([
    ['9007199254740991', 9007199254740991],
    ['-9007199254740991', -9007199254740991],
    ['9007199254740992', '9007199254740992'],
    ['-9007199254740993', '-9007199254740993'],
    ['12345678901234567890123456789012345678', '12345678901234567890123456789012345678'],
    ['1E+20', '100000000000000000000'],
    ['-1.5E20', '-150000000000000000000'],
    ['1E+2', 100],
    ['1E-2', 0.01],
    // Rounded: only whole numbers are kept exactly.
    ['0.12345678901234567890', 0.12345678901234568],
    ['9007199254740993.5', 9007199254740994],
  ])('shows the number %s as %p', (number, shown) => {
    expect(recordToJson({ value: { N: number } })).toEqual({ value: shown });
  });

  test('shows binary values in Base64', () => {
    expect(recordToJson({ value: { B: bytes('hello') }, empty: { B: bytes('') } })).toEqual({
      value: 'aGVsbG8=',
      empty: '',
    });
  });

  test('converts sets and nested values too', () => {
    const record = recordToJson({
      numbers: { NS: ['1', '9007199254740993'] },
      binaries: { BS: [bytes('hello'), bytes('bye')] },
      nested: {
        M: { list: { L: [{ N: '9007199254740993' }, { B: bytes('hello') }, { M: { b: { B: bytes('bye') } } }] } },
      },
    });

    expect(JSON.parse(JSON.stringify(record))).toEqual({
      numbers: [1, '9007199254740993'],
      binaries: ['aGVsbG8=', 'Ynll'],
      nested: { list: ['9007199254740993', 'aGVsbG8=', { b: 'Ynll' }] },
    });
  });
});
