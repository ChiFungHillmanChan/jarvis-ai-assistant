// An in-memory stand-in for the DynamoDB document client, for the credit ledger tests. It implements only what
// the ledger code sends: Get, Put, Delete, Update, Query and TransactWrite, with the handful of condition, key
// and update expressions used there. Anything else throws, so a new expression cannot pass a test unnoticed.
// A transaction is all-or-nothing and fails with TransactionCanceledException, as DynamoDB's does.

const copy = value => (value === undefined ? undefined : structuredClone(value));

function named(name, message = name) {
  return Object.assign(new Error(message), { name });
}

exports.createFakeDynamo = function createFakeDynamo(schemas) {
  // schemas: { tableName: { key: ['pk', 'sk'], indexes: { 'due-index': ['due', 'dueAt'] } } }
  const tables = new Map(Object.keys(schemas).map(name => [name, new Map()]));
  const log = [];
  const hooks = { beforeWrite: null, failNext: null };

  const schema = table => {
    if (!schemas[table]) throw new Error(`fake dynamo: unknown table ${table}`);
    return schemas[table];
  };
  const keyOf = (table, source) => schema(table).key.map(name => {
    if (typeof source[name] !== 'string') throw new Error(`fake dynamo: ${table} key ${name} must be a string`);
    return source[name];
  }).join('\u0000');
  const rows = table => { schema(table); return tables.get(table); };

  const resolve = (token, input) => {
    const text = token.trim();
    if (text.startsWith(':')) {
      if (!(text in (input.ExpressionAttributeValues ?? {}))) throw new Error(`fake dynamo: no value for ${text}`);
      return { value: input.ExpressionAttributeValues[text] };
    }
    if (text.startsWith('#')) {
      const name = input.ExpressionAttributeNames?.[text];
      if (!name) throw new Error(`fake dynamo: no name for ${text}`);
      return { path: name };
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) throw new Error(`fake dynamo: cannot read "${text}"`);
    return { path: text };
  };
  const path = (token, input) => {
    const out = resolve(token, input);
    if (!out.path) throw new Error(`fake dynamo: expected an attribute, got ${token}`);
    return out.path;
  };
  const operand = (token, input, item) => {
    const out = resolve(token, input);
    return out.path ? item?.[out.path] : out.value;
  };

  function holds(expression, input, item) {
    if (!expression) return true;
    return expression.split(/\s+AND\s+/).every(part => {
      const clause = part.trim();
      let m;
      if ((m = clause.match(/^attribute_not_exists\((.+)\)$/))) return item === undefined || item[path(m[1], input)] === undefined;
      if ((m = clause.match(/^attribute_exists\((.+)\)$/))) return item !== undefined && item[path(m[1], input)] !== undefined;
      if ((m = clause.match(/^begins_with\((.+),(.+)\)$/))) return String(operand(m[1], input, item) ?? '').startsWith(operand(m[2], input, item));
      if ((m = clause.match(/^(\S+)\s*(=|<=|>=|<|>)\s*(\S+)$/))) {
        const [left, right] = [operand(m[1], input, item), operand(m[3], input, item)];
        if (left === undefined || right === undefined) return false;
        return { '=': left === right, '<=': left <= right, '>=': left >= right, '<': left < right, '>': left > right }[m[2]];
      }
      throw new Error(`fake dynamo: unsupported condition "${clause}"`);
    });
  }

  function update(item, input) {
    const next = { ...item };
    const clauses = input.UpdateExpression.split(/\s*\b(ADD|SET|REMOVE)\b\s*/).filter(Boolean);
    for (let i = 0; i < clauses.length; i += 2) {
      const [verb, body] = [clauses[i], clauses[i + 1]];
      // Commas inside if_not_exists(...) do not separate assignments.
      const parts = body.split(/,(?![^(]*\))/).map(part => part.trim());
      for (const part of parts) {
        if (verb === 'ADD') {
          const [target, value] = part.split(/\s+/);
          const amount = operand(value, input, item);
          if (typeof amount !== 'number') throw new Error('fake dynamo: ADD supports numbers only');
          const name = path(target, input);
          next[name] = (next[name] ?? 0) + amount;
        } else if (verb === 'SET') {
          const [target, source] = part.split(/\s*=\s*/);
          const name = path(target, input);
          const m = source.match(/^if_not_exists\((.+),(.+)\)$/);
          next[name] = m ? (item?.[path(m[1], input)] ?? copy(operand(m[2], input, item))) : copy(operand(source, input, item));
        } else if (verb === 'REMOVE') {
          delete next[path(part, input)];
        }
      }
    }
    return next;
  }

  // Each write is checked against the table as it stands, then applied.
  function check(kind, input) {
    const table = rows(input.TableName);
    const id = keyOf(input.TableName, kind === 'Put' ? input.Item : input.Key);
    return { table, id, ok: holds(input.ConditionExpression, input, table.get(id)) };
  }
  function applyWrite(kind, input, table, id) {
    if (kind === 'Put') table.set(id, copy(input.Item));
    else if (kind === 'Delete') table.delete(id);
    else if (kind === 'Update') table.set(id, update(table.get(id) ?? copy(input.Key), input));
  }

  async function write(kind, input) {
    log.push({ kind, input: copy(input) });
    if (hooks.beforeWrite) await hooks.beforeWrite(kind, input);
    if (hooks.failNext) { const error = hooks.failNext; hooks.failNext = null; throw error; }
    const { table, id, ok } = check(kind, input);
    if (!ok) throw named('ConditionalCheckFailedException');
    applyWrite(kind, input, table, id);
    return {};
  }

  return {
    hooks,
    log,
    /** Every row of a table, for assertions. */
    all: table => [...rows(table).values()].map(copy),
    item: (table, key) => copy(rows(table).get(keyOf(table, key))),
    seed: (table, item) => { rows(table).set(keyOf(table, item), copy(item)); },

    async get(input) {
      log.push({ kind: 'Get', input: copy(input) });
      return { Item: copy(rows(input.TableName).get(keyOf(input.TableName, input.Key))) };
    },
    put: input => write('Put', input),
    delete: input => write('Delete', input),
    update: input => write('Update', input),

    async query(input) {
      log.push({ kind: 'Query', input: copy(input) });
      const keys = input.IndexName ? schema(input.TableName).indexes?.[input.IndexName] : schema(input.TableName).key;
      if (!keys) throw new Error(`fake dynamo: unknown index ${input.IndexName}`);
      const [hash, range] = keys;
      const conditions = input.KeyConditionExpression.split(/\s+AND\s+/);
      if (path(conditions[0].split('=')[0], input) !== hash) throw new Error('fake dynamo: a query must start with the partition key');
      let found = [...rows(input.TableName).values()].filter(item => item[hash] !== undefined && holds(input.KeyConditionExpression, input, item));
      if (range) found.sort((a, b) => (a[range] < b[range] ? -1 : a[range] > b[range] ? 1 : 0));
      if (input.ScanIndexForward === false) found.reverse();
      if (input.ExclusiveStartKey) {
        // As DynamoDB does: the start key is a position, whether or not a row with that key exists.
        const startId = keyOf(input.TableName, input.ExclusiveStartKey);
        const at = found.findIndex(item => keyOf(input.TableName, item) === startId);
        if (at >= 0) found = found.slice(at + 1);
        else {
          const from = input.ExclusiveStartKey[range];
          if (typeof from !== 'string') throw new Error('fake dynamo: ExclusiveStartKey lacks the sort key');
          found = found.filter(item => (input.ScanIndexForward === false ? item[range] < from : item[range] > from));
        }
      }
      const page = input.Limit ? found.slice(0, input.Limit) : found;
      const last = page.length < found.length ? page.at(-1) : undefined;
      const tableKeys = schema(input.TableName).key;
      return {
        Items: page.map(copy),
        ...(last ? { LastEvaluatedKey: Object.fromEntries([...new Set([...tableKeys, ...keys])].map(name => [name, last[name]])) } : {}),
      };
    },

    async transact(input) {
      log.push({ kind: 'Transact', input: copy(input) });
      if (hooks.beforeWrite) await hooks.beforeWrite('Transact', input);
      if (hooks.failNext) { const error = hooks.failNext; hooks.failNext = null; throw error; }
      const items = input.TransactItems;
      if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw new Error('fake dynamo: a transaction holds 1 to 100 items');
      const seen = new Set();
      const checked = items.map(entry => {
        const kinds = Object.keys(entry);
        if (kinds.length !== 1 || !['Put', 'Delete', 'Update', 'ConditionCheck'].includes(kinds[0])) throw new Error('fake dynamo: unsupported transaction item');
        const kind = kinds[0];
        const result = check(kind, entry[kind]);
        const unique = `${entry[kind].TableName}\u0000${result.id}`;
        if (seen.has(unique)) throw named('ValidationException', 'Transaction request cannot include multiple operations on one item');
        seen.add(unique);
        return { kind, input: entry[kind], ...result };
      });
      if (checked.some(entry => !entry.ok)) {
        throw Object.assign(named('TransactionCanceledException'), { CancellationReasons: checked.map(entry => ({ Code: entry.ok ? 'None' : 'ConditionalCheckFailed' })) });
      }
      for (const entry of checked) applyWrite(entry.kind, entry.input, entry.table, entry.id);
      return {};
    },
  };
};
