import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentTemplate } from '../../test-support/payment-template.cjs';

// Audit id IAM-06. Real tables, keyed and indexed as the Data stack builds them, so a grant that reached an index
// or lacked its data key permission would show.
const withRealTables = (aiAutoTrial: boolean) => paymentTemplate({}, (base: any, cdk: any) => {
  const ddb = cdk.aws_dynamodb;
  const key = new cdk.aws_kms.Key(base, 'DataKey');
  const table = (id: string, pk: string, sk?: string, index?: [string, string]) => {
    const made = new ddb.Table(base, id, {
      partitionKey: { name: pk, type: ddb.AttributeType.STRING },
      ...(sk ? { sortKey: { name: sk, type: ddb.AttributeType.STRING } } : {}),
      encryption: ddb.TableEncryption.CUSTOMER_MANAGED, encryptionKey: key,
    });
    if (index) made.addGlobalSecondaryIndex({ indexName: index[0], partitionKey: { name: index[1], type: ddb.AttributeType.STRING } });
    return made;
  };
  return {
    aiAutoTrial,
    userMetaTable: table('TblUsers', 'userId', undefined, ['byStripeCustomer', 'stripeCustomerId']),
    aiTables: {
      usage: table('TblUsage', 'userId', 'sk', ['periodKey-index', 'periodKey']),
      period: table('TblPeriod', 'userId', 'periodKey'),
      grants: table('TblGrants', 'userId', 'grantId'),
      config: table('TblConfig', 'config'),
      credits: table('TblCredits', 'pk', 'sk', ['due-index', 'due']),
    },
  };
});

const TABLES = ['TblUsers', 'TblUsage', 'TblPeriod', 'TblGrants', 'TblConfig', 'TblCredits'];
const asList = (v: any): any[] => (Array.isArray(v) ? v : [v]);
const statements = (t: any, name: string): any[] => {
  const fn = (Object.values(t.Resources) as any[]).find(r => r.Type === 'AWS::Lambda::Function' && r.Properties.FunctionName === `jarvis-sandbox-${name}`);
  assert.ok(fn, name);
  const role = fn.Properties.Role['Fn::GetAtt'][0];
  return (Object.values(t.Resources) as any[])
    .filter(r => r.Type === 'AWS::IAM::Policy' && r.Properties.Roles.some((x: any) => x.Ref === role))
    .flatMap(r => r.Properties.PolicyDocument.Statement);
};
/** Per table (or index): the DynamoDB actions a function's role is allowed. */
function granted(t: any, name: string): Record<string, string[]> {
  const out: Record<string, Set<string>> = {};
  for (const s of statements(t, name)) {
    const actions = asList(s.Action).filter((a: string) => a.startsWith('dynamodb:'));
    if (actions.length === 0) continue;
    assert.equal(s.Effect, 'Allow');
    for (const resource of asList(s.Resource)) {
      const text = JSON.stringify(resource);
      const table = TABLES.filter(id => text.includes(id));
      assert.equal(table.length, 1, `${name}: one table per resource: ${text}`);
      const where = text.includes('/index/') ? `${table[0]}/index` : table[0];
      for (const action of actions) (out[where] ??= new Set()).add(action);
    }
  }
  return Object.fromEntries(Object.entries(out).map(([where, actions]) => [where, [...actions].sort()]));
}
const keyActions = (t: any, name: string) =>
  [...new Set(statements(t, name).filter((s: any) => JSON.stringify(s.Resource).includes('DataKey')).flatMap((s: any) => asList(s.Action)))].sort();

const READ_WRITE = ['dynamodb:GetItem', 'dynamodb:UpdateItem'];
const KEY_READ = ['kms:Decrypt', 'kms:DescribeKey'];
const KEY_WRITE = ['kms:Decrypt', 'kms:DescribeKey', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:ReEncrypt*'];

test('each function gets exactly the calls its code makes on the user table, on the table ARN only', () => {
  const t = withRealTables(true);
  // lambda/stripe-checkout/billing.ts: userRow is a GetItem; updateUser and the billing lock are UpdateItems. The
  // webhook, checkout and top-up use all three. No function queries the byStripeCustomer index, scans, puts or deletes.
  for (const name of ['stripe-webhook', 'stripe-checkout', 'stripe-topup']) {
    assert.deepEqual(granted(t, name).TblUsers, READ_WRITE, name);
    assert.deepEqual(keyActions(t, name), KEY_WRITE, name);
  }
  // lambda/me/access-request.ts: the conditional UpdateItem that records the request, and a GetItem when it was already recorded.
  assert.deepEqual(granted(t, 'ai-access-request').TblUsers, READ_WRITE);
  // lambda/stripe-portal/index.ts: userRow only.
  assert.deepEqual(granted(t, 'stripe-portal'), { TblUsers: ['dynamodb:GetItem'] });
  assert.deepEqual(keyActions(t, 'stripe-portal'), KEY_READ);
  // The history routes and the scheduled ledger job never read a user row.
  for (const name of ['ai-history', 'ai-credit-maintenance']) assert.equal(granted(t, name).TblUsers, undefined, name);
  // Nobody reaches any index of the user table.
  for (const name of ['stripe-webhook', 'stripe-checkout', 'stripe-topup', 'stripe-portal', 'me', 'ai-access-request', 'ai-history', 'ai-credit-maintenance']) {
    assert.equal(granted(t, name)['TblUsers/index'], undefined, name);
  }
});

test('GET /me gets exactly the calls its code makes, table by table', () => {
  // lambda/me/index.ts: the user row is read (GetItem) and lastSeenAt written (UpdateItem); the grants are queried;
  // the period row and the config row are GetItems; the credit ledger is queried (loadState, readNotices).
  assert.deepEqual(granted(withRealTables(false), 'me'), {
    TblUsers: READ_WRITE,
    TblGrants: ['dynamodb:Query'],
    TblPeriod: ['dynamodb:GetItem'],
    TblConfig: ['dynamodb:GetItem'],
    TblCredits: ['dynamodb:Query'],
  });
  // With automatic trials on: the conditional PutItem of the trial row and the UpdateItem of the day's counter.
  const trial = withRealTables(true);
  assert.deepEqual(granted(trial, 'me'), {
    TblUsers: READ_WRITE,
    TblGrants: ['dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem'],
    TblPeriod: ['dynamodb:GetItem'],
    TblConfig: ['dynamodb:GetItem'],
    TblCredits: ['dynamodb:Query'],
  });
  // It writes the user row, so it keeps the encrypt permissions on the data key.
  assert.deepEqual(keyActions(trial, 'me'), KEY_WRITE);
});
