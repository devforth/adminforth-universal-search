import { AdminForthPlugin, AdminForthBaseConnector, AdminForthResource, IAdminForth, AdminForthDataTypes, Filters } from 'adminforth';
import { PluginOptions, UniversalSearchColumnConfig } from './types.js';

export default class UniversalSearchPlugin extends AdminForthPlugin {
  options: PluginOptions;
  resourceConfig!: AdminForthResource;
  adminforth!: IAdminForth;

  constructor(options: PluginOptions) {
    super(options, import.meta.url);
    this.options = options;
  }

  instanceUniqueRepresentation(_pluginOptions: any): string {
    return `${this.resourceConfig.resourceId}-universal-search`;
  }

  async modifyResourceConfig(adminforth: IAdminForth, resourceConfig: AdminForthResource) {
    super.modifyResourceConfig(adminforth, resourceConfig);
    this.adminforth = adminforth;
    this.resourceConfig = resourceConfig;

    if (!this.resourceConfig.options) this.resourceConfig.options = {} as any;
    if (!this.resourceConfig.options.pageInjections) this.resourceConfig.options.pageInjections = {} as any;
    if (!this.resourceConfig.options.pageInjections.list) this.resourceConfig.options.pageInjections.list = {} as any;

    const columns: UniversalSearchColumnConfig[] | undefined = this.options.columns;
    if (!columns || !columns.length) {
      throw new Error('[UniversalSearchPlugin] Missing required "columns" array in UniversalSearchPlugin options');
    }

    const virtualFieldName = '_universal_search';
    const ephemeral = true;

    if (!Array.isArray(this.resourceConfig.columns)) this.resourceConfig.columns = [] as any;
    const exists = (this.resourceConfig.columns as any[]).some(c => c.name === virtualFieldName);
    if (!exists) {
      (this.resourceConfig.columns as any[]).push({
        name: virtualFieldName,
        virtual: true,
        type: AdminForthDataTypes.STRING,
        label: 'Universal Search',
        showIn: { all: false },
      });
    }

    const injection = {
      file: this.componentPath('UniversalSearchInput.vue'),
      meta: {
        thinEnoughToShrinkTable: true,
        pluginInstanceId: this.pluginInstanceId,
        columns: columns.map(col => ({
          name: col.name,
          caseSensitive: col.caseSensitive ?? false,
          searchBy: col.searchBy || 'valueOnly',
          exact: col.exact ?? false,
        })),
        debounceMs: this.options.debounceMs ?? 500,
        placeholder: this.options.placeholder || '',
      }
    };

    const listInjections: any = this.resourceConfig.options.pageInjections.list as any;
    const current = listInjections.beforeActionButtons;
    if (!current) listInjections.beforeActionButtons = [injection];
    else if (Array.isArray(current)) current.push(injection as any);
    else listInjections.beforeActionButtons = [current as any, injection as any];

    if (!this.resourceConfig.hooks) this.resourceConfig.hooks = {} as any;
    if (!this.resourceConfig.hooks.list) this.resourceConfig.hooks.list = {} as any;
    const originalBefore = this.resourceConfig.hooks.list.beforeDatasourceRequest;

const VIRTUAL_FIELD = '_universal_search';

// the core refuses the whole search when one column can't hold the term, 'pent' in a price
const isAccepted = async (filter: any): Promise<boolean> => {
  const connector = this.adminforth.connectors[this.resourceConfig.dataSource] as AdminForthBaseConnector;
  try {
    if (filter.operator !== 'eq') return connector.validateAndNormalizeFilters(filter, this.resourceConfig).ok;
    // only the database knows what it can compare with a time, an enum, a date or a short integer
    await connector.getData({ resource: this.resourceConfig, limit: 1, offset: 0, sort: [], filters: Filters.AND(filter), getTotals: false });
    return true;
  } catch {
    return false;
  }
};

const transformFilters = async (filters: any[]): Promise<any[]> => {
  const uuidColumns = new Set((this.resourceConfig.columns as any[]).filter(c => c._underlineType === 'uuid').map(c => c.name));
  return (await Promise.all((filters ?? []).map(async f => {
    if (!f) return [];
    const op = String(f.operator ?? '').toLowerCase();
    if (op === 'or' || op === 'and') {
      const subFilters = await transformFilters(f.subFilters || []);
      return op === 'and' && !subFilters.length ? [] : [{ ...f, subFilters }];
    }
    if (f.field === VIRTUAL_FIELD) {
      const term = String(f.value ?? '').trim();
      if (!term) return [];
      const sub: any[] = [];

      for (const col of columns) {
        const hasKeyColumn = (this.resourceConfig.columns as any[]).some(c => c.name === `${col.name}__key`);
        const searchBy = (hasKeyColumn && (col.searchBy === 'labelOnly' ? 'keyOnly' : col.searchBy)) || 'valueOnly';
        const add = async (field: string) => {
          const column = this.resourceConfig.columns.find(c => c.name === field);
          // core before 4.30.1 takes only numbers for these types. A longer integer stays a text, a JS number would round it
          // with strictFilters a part of a number is searched as typed
          const isNumber = (col.exact || !(this.adminforth.connectors[this.resourceConfig.dataSource] as any).strictFilters)
            && (column?.type === AdminForthDataTypes.FLOAT || (column?.type === AdminForthDataTypes.INTEGER && Number.isSafeInteger(Number(term))));
          const value = isNumber ? Number(term) : term;
          // Postgres refuses to compare a uuid column with a term that is not a uuid
          const notUuid = uuidColumns.has(col.name) && !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(term);
          const operator = col.exact && !notUuid ? 'EQ' : col.caseSensitive ? 'LIKE' : 'ILIKE';
          const filter = Filters[operator](field, value);
          // an unknown column stays, the error of the core names it
          if (!column || await isAccepted(filter)) sub.push(filter);
        };
        if (searchBy === 'valueOnly') await add(col.name);
        else if (searchBy === 'keyOnly') await add(`${col.name}__key`);
        else { await add(col.name); await add(`${col.name}__key`); }
      }

      if (!sub.length) {
        // never true: without a filter the search would show all records
        const { name } = this.resourceConfig.columns.find(c => c.primaryKey);
        return [Filters.AND(Filters.IS_EMPTY(name), Filters.IS_NOT_EMPTY(name))];
      }
      return [Filters.OR(...sub)];
    }
    return [f];
  }))).flat();
};

const transformer = async ({ query }: { query: any }) => {
  const term = String(
    (query?.body?.__universal_search_term ??
     query?.__universal_search_term ??
     '')
  ).trim();

  // never read query.body.filters: it is client-controlled and skipped by core's raw-filter guard
  const incoming = [query?.filters ?? []].flat();

  const withVirtual = term
    ? [...incoming, { field: VIRTUAL_FIELD, operator: 'eq', value: term }]
    : incoming;

  const transformed = await transformFilters(withVirtual);

  query.filters = transformed;
  query.body = { ...(query.body || {}), filters: transformed };

  if (query.body.__universal_search_term !== undefined) {
    delete query.body.__universal_search_term;
  }

  return { ok: true, error: '' };
};

    if (!originalBefore) {
      this.resourceConfig.hooks.list.beforeDatasourceRequest = [transformer];
    } else if (Array.isArray(originalBefore)) {
      originalBefore.push(transformer);
      this.resourceConfig.hooks.list.beforeDatasourceRequest = originalBefore;
    } else {
      this.resourceConfig.hooks.list.beforeDatasourceRequest = [originalBefore, transformer];
    }
  }
}
