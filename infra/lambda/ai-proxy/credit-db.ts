import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { CreditStore, Db } from './credit-store';
import { writeCreditFlagMetric, writeCreditRejectedLog } from './log';

/** The credit ledger's calls on a DynamoDB document client. */
export function creditDb(client: { send(command: any): Promise<any> }): Db {
  return {
    get: input => client.send(new GetCommand(input as any)),
    query: input => client.send(new QueryCommand(input as any)),
    put: input => client.send(new PutCommand(input as any)),
    delete: input => client.send(new DeleteCommand(input as any)),
    transact: input => client.send(new TransactWriteCommand(input as any)),
  };
}

/**
 * The ledger on the given table. Every flag it raises also becomes a metric, which the founder's alarm watches,
 * and every write DynamoDB refused for a reason other than a lost race is logged.
 */
export function creditStore(client: { send(command: any): Promise<any> }, table: string, env: string): CreditStore {
  return { db: creditDb(client), table, onFlags: flags => { for (const flag of flags) writeCreditFlagMetric(flag, env); }, onRejected: writeCreditRejectedLog };
}
