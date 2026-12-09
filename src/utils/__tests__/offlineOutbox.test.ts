import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getOfflineSyncState } from '../../firebase';
import type { Sale } from '../../types';
import { ApiHttpError, type SaleCompleteRequestPayload } from '../apiClient';
import {
  configureOutboxForTests,
  discardConflictItem,
  flushOfflineOutbox,
  getOutboxItems,
  reconcileConflictItem,
  resetOutboxForTests,
  submitSaleWithOutboxFallback,
} from '../offlineOutbox';

function makeSamplePayload(
  clientSaleId: string,
  overrides: Partial<SaleCompleteRequestPayload> = {}
): SaleCompleteRequestPayload {
  return {
    storeId: 'store_1',
    clientSaleId,
    invoiceNumber: `INV-${clientSaleId}`,
    dateKey: '2026-12-09',
    orderType: 'takeaway',
    items: [
      {
        productId: 'prod_1',
        name: 'Chai',
        quantity: 1,
        unitPrice: 120,
        costPrice: 50,
        lineTotal: 120,
        sku: 'C1',
        barcode: '',
      },
    ],
    paymentMethod: 'cash',
    amountTendered: 150,
    ...overrides,
  };
}

function makeSamplePreview(clientSaleId: string): Sale {
  return {
    id: clientSaleId,
    ownerId: 'owner_1',
    storeId: 'store_1',
    clientSaleId,
    invoiceNumber: `INV-${clientSaleId}`,
    dateKey: '2026-12-09',
    items: [
      {
        productId: 'prod_1',
        name: 'Chai',
        quantity: 1,
        unitPrice: 120,
        costPrice: 50,
        lineTotal: 120,
        sku: 'C1',
        barcode: '',
      },
    ],
    itemCount: 1,
    subtotal: 120,
    discount: 0,
    taxRate: 0,
    taxAmount: 0,
    total: 120,
    totalCost: 50,
    profit: 70,
    paymentMethod: 'cash',
    amountTendered: 150,
    changeDue: 30,
    orderType: 'takeaway',
    tableNumber: '',
    customerName: 'Walk-in Customer',
    customerPhone: '',
    employeeId: '',
    employeeName: '',
    status: 'completed',
    createdAt: null,
    updatedAt: null,
  };
}

describe('Offline IndexedDB Outbox', () => {
  beforeEach(async () => {
    await resetOutboxForTests();
  });

  it('queues bill cleanly when offline and updates pending sync count', async () => {
    configureOutboxForTests({
      disableIndexedDb: true,
      onlineChecker: () => false,
      userIdProvider: () => 'uid_1',
      transport: vi.fn(),
    });

    const result = await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('sale_off_1'),
      localSalePreview: makeSamplePreview('sale_off_1'),
    });

    expect(result.queuedOffline).toBe(true);
    expect(result.sale.syncSource).toBe('offline_outbox');

    const items = await getOutboxItems();
    expect(items).toHaveLength(1);
    expect(items[0].status).toBe('queued');
    expect(getOfflineSyncState().outboxQueuedCount).toBe(1);
  });

  it('queues bill on 6s timeout error, while rethrowing online 409 rejection immediately', async () => {
    const timeoutErr = new Error('Request timed out');
    timeoutErr.name = 'TimeoutError';

    configureOutboxForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      userIdProvider: () => 'uid_1',
      transport: vi.fn().mockRejectedValueOnce(timeoutErr),
    });

    const queuedRes = await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('sale_timeout_1'),
      localSalePreview: makeSamplePreview('sale_timeout_1'),
    });
    expect(queuedRes.queuedOffline).toBe(true);
    expect((await getOutboxItems())).toHaveLength(1);

    configureOutboxForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      userIdProvider: () => 'uid_1',
      transport: vi
        .fn()
        .mockRejectedValueOnce(
          new ApiHttpError(409, 'Insufficient stock', 'INSUFFICIENT_STOCK')
        ),
    });

    await expect(
      submitSaleWithOutboxFallback({
        payload: makeSamplePayload('sale_409_live'),
        localSalePreview: makeSamplePreview('sale_409_live'),
      })
    ).rejects.toThrow('Insufficient stock');

    // Live 409 was NOT added to outbox
    expect((await getOutboxItems())).toHaveLength(1);
  });

  it('replays queued bills in strict FIFO order on reconnect', async () => {
    let online = false;
    const deliveredIds: string[] = [];

    configureOutboxForTests({
      disableIndexedDb: true,
      onlineChecker: () => online,
      userIdProvider: () => 'uid_1',
      transport: async (payload) => {
        deliveredIds.push(payload.clientSaleId);
        return {
          ok: true,
          idempotentReplay: false,
          sale: makeSamplePreview(payload.clientSaleId),
        };
      },
    });

    await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('fifo_1'),
      localSalePreview: makeSamplePreview('fifo_1'),
    });
    await new Promise((r) => setTimeout(r, 5));
    await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('fifo_2'),
      localSalePreview: makeSamplePreview('fifo_2'),
    });

    expect((await getOutboxItems())).toHaveLength(2);

    online = true;
    await flushOfflineOutbox();

    expect(deliveredIds).toEqual(['fifo_1', 'fifo_2']);
    expect((await getOutboxItems())).toHaveLength(0);
    expect(getOfflineSyncState().outboxQueuedCount).toBe(0);
  });

  it('marks 409 TABLE_ALREADY_CLEARED as conflict without retry loops and allows reconcile or discard', async () => {
    let online = false;

    configureOutboxForTests({
      disableIndexedDb: true,
      onlineChecker: () => online,
      userIdProvider: () => 'uid_1',
      transport: async (payload) => {
        if (!payload.skipTableCheck) {
          throw new ApiHttpError(
            409,
            'Table was already settled on another device.',
            'TABLE_ALREADY_CLEARED'
          );
        }
        return {
          ok: true,
          idempotentReplay: false,
          sale: makeSamplePreview(payload.clientSaleId),
        };
      },
    });

    await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('tbl_conflict_1', {
        orderType: 'dine_in',
        expectedTableId: 'tbl_1',
      }),
      localSalePreview: makeSamplePreview('tbl_conflict_1'),
    });

    await submitSaleWithOutboxFallback({
      payload: makeSamplePayload('discard_me'),
      localSalePreview: makeSamplePreview('discard_me'),
    });

    online = true;
    await flushOfflineOutbox();

    const itemsAfterFirstFlush = await getOutboxItems();
    expect(itemsAfterFirstFlush).toHaveLength(2);
    expect(itemsAfterFirstFlush.every((i) => i.status === 'conflict')).toBe(true);
    expect(getOfflineSyncState().outboxConflictCount).toBe(2);

    // Reconcile first conflict with skipTableCheck: true
    await reconcileConflictItem('tbl_conflict_1', { skipTableCheck: true });
    expect((await getOutboxItems()).map((i) => i.clientSaleId)).toEqual(['discard_me']);

    // Discard second conflict
    await discardConflictItem('discard_me');
    expect((await getOutboxItems())).toHaveLength(0);
    expect(getOfflineSyncState().outboxConflictCount).toBe(0);
  });
});
