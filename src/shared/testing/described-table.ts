type KeyTypes = Record<string, 'S' | 'N' | 'B'>;

// The DescribeTable answer for a table with these keys, each given as its name and type.
export function describedTable(partitionKey: KeyTypes, sortKey: KeyTypes = {}) {
  return {
    Table: {
      KeySchema: [
        ...Object.keys(partitionKey).map((name) => ({ AttributeName: name, KeyType: 'HASH' })),
        ...Object.keys(sortKey).map((name) => ({ AttributeName: name, KeyType: 'RANGE' })),
      ],
      AttributeDefinitions: Object.entries({ ...partitionKey, ...sortKey }).map(([name, type]) => ({
        AttributeName: name,
        AttributeType: type,
      })),
    },
  };
}
