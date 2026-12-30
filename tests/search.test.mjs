import test from 'node:test';
import assert from 'node:assert/strict';
import { AdminForthBaseConnector } from 'adminforth';
import UniversalSearch from '../dist/index.js';

// checks the filters as the core does before a query, without a database
class Connector extends AdminForthBaseConnector {
  setFieldValue(field, value) {
    return value;
  }

  // refuses a value as the database would
  async getDataWithOriginalTypes({ resource, filters }) {
    for (const { field, value } of filters.subFilters) {
      const { refuses } = resource.columns.find(({ name }) => name === field);
      if (refuses?.test(value)) throw new Error(`invalid input: "${value}"`);
    }
    return [];
  }
}

// filters the database gets after a search for `term`, `price` has the given type
async function search(term, searchedColumns, priceType = { type: 'integer' }) {
  const columns = [
    { name: 'id', type: 'integer', primaryKey: true },
    { name: 'title', type: 'string' },
    { name: 'price', ...priceType },
  ];
  const resource = { resourceId: 'aparts', dataSource: 'db', columns, dataSourceColumns: [...columns] };
  const connector = new Connector();
  const plugin = new UniversalSearch({ columns: searchedColumns });
  await plugin.modifyResourceConfig({ codeInjector: { srcFoldersToSync: {}, allComponentNames: {} }, connectors: { db: connector } }, resource);

  const query = { filters: [{ field: '_universal_search', operator: 'eq', value: term }] };
  await resource.hooks.list.beforeDatasourceRequest[0]({ query });
  return connector.validateAndNormalizeFilters(query.filters, resource).normalizedFilters;
}

const titleHas = (value) => ({ field: 'title', operator: 'ilike', value });

for (const type of ['integer', 'float', 'decimal', 'datetime', 'boolean']) {
  for (const exact of [true, false]) {
    test(`a word is searched only in the text column next to a ${type} one, exact: ${exact}`, async () => {
      const filters = await search('pent', [{ name: 'title' }, { name: 'price', exact }], { type });
      assert.deepEqual(filters, [{ operator: 'or', subFilters: [titleHas('pent')] }]);
    });
  }
}

// the database itself refuses to compare these, the core lets any text through. A bigint is a string column with int under it
for (const [name, priceType, fitting] of [
  ['bigint', { type: 'string', _underlineType: 'int', refuses: /pent/ }, '9007199254740993'],
  ['date', { type: 'date', refuses: /pent/ }, '2026-12-30'],
  ['date in another form', { type: 'date', refuses: /pent/ }, 'Dec 30, 2026'],
  ['enum', { type: 'unknown', refuses: /pent/ }, 'open'],
]) {
  test(`an exact ${name} column is searched only by a term it can hold`, async () => {
    const searchedColumns = [{ name: 'title' }, { name: 'price', exact: true }];
    assert.deepEqual(await search('pent', searchedColumns, priceType), [{ operator: 'or', subFilters: [titleHas('pent')] }]);
    assert.deepEqual(await search(fitting, searchedColumns, priceType), [
      { operator: 'or', subFilters: [titleHas(fitting), { field: 'price', operator: 'eq', value: fitting }] },
    ]);
  });
}

test('a number is searched in the number column too', async () => {
  const filters = await search('100', [{ name: 'title' }, { name: 'price', exact: true }]);
  assert.deepEqual(filters, [{ operator: 'or', subFilters: [titleHas('100'), { field: 'price', operator: 'eq', value: 100 }] }]);
});

test('a part of a number is still searched as text when the column is not exact', async () => {
  const filters = await search('10', [{ name: 'price' }]);
  assert.deepEqual(filters, [{ operator: 'or', subFilters: [{ field: 'price', operator: 'ilike', value: 10 }] }]);
});

test('a fraction is not searched in an integer column', async () => {
  const filters = await search('5.5', [{ name: 'title' }, { name: 'price', exact: true }]);
  assert.deepEqual(filters, [{ operator: 'or', subFilters: [titleHas('5.5')] }]);
});

test('a long integer is not searched as a rounded number', async () => {
  const filters = await search('9007199254740993', [{ name: 'title' }, { name: 'price', exact: true }]);
  assert.ok(filters[0].subFilters.every(({ value }) => value !== 9007199254740992));
});

test('a term that fits none of the columns finds nothing, not all records', async () => {
  const filters = await search('pent', [{ name: 'price', exact: true }]);
  assert.deepEqual(filters, [{
    operator: 'and',
    subFilters: [
      { field: 'id', operator: 'isEmpty', value: null },
      { field: 'id', operator: 'isNotEmpty', value: null },
    ],
  }]);
});

test('a searched column which the resource does not have is still an error', async () => {
  await assert.rejects(search('pent', [{ name: 'title' }, { name: 'prise' }]), /Field 'prise' not found/);
});

test('an integer the column can not hold is left out', async () => {
  const filters = await search('380501234567', [{ name: 'title' }, { name: 'price', exact: true }], { type: 'integer', refuses: /^380501234567$/ });
  assert.deepEqual(filters, [{ operator: 'or', subFilters: [titleHas('380501234567')] }]);
});
