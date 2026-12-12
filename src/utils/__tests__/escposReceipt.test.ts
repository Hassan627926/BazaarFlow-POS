import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Sale, StoreConfig } from '../../types';
import {
  BLACKCOPPER_PRINTER_NAME,
  buildEscPosReceiptBytes,
  ESCPOS_CMD,
  printReceiptWithQzTray,
  QZ_TRAY_SETUP_STEPS,
  QzTrayPrintError,
  THERMAL_80MM_COLUMNS,
  type QzClientLike,
} from '../escposReceipt';

function makeStore(overrides: Partial<StoreConfig> = {}): StoreConfig {
  return {
    id: 'store_1',
    ownerId: 'owner_1',
    name: 'BazaarFlow Thermal Mart',
    businessType: 'retail',
    logoDataUrl: '',
    primaryColor: '#0F766E',
    accentColor: '#0D9488',
    currency: 'PKR',
    taxRate: 18,
    address: 'Gulberg III, Lahore',
    phone: '0300-1234567',
    receiptFooter: 'Thanks for shopping!',
    fbrEnabled: true,
    fbrPosId: '123456',
    ...overrides,
  };
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_bc100ac',
    ownerId: 'owner_1',
    storeId: 'store_1',
    invoiceNumber: 'INV-2026-0099',
    dateKey: '2026-12-12',
    items: [
      {
        productId: 'p1',
        name: 'Basmati Rice 5kg Super Kernel Export Quality',
        quantity: 2,
        unitPrice: 1800,
        costPrice: 1500,
        lineTotal: 3600,
        sku: 'RICE-5K',
        barcode: '896100000001',
        note: 'Sealed bag',
      },
    ],
    itemCount: 2,
    subtotal: 3600,
    discount: 100,
    taxRate: 18,
    taxAmount: 630,
    total: 4130,
    totalCost: 3000,
    profit: 500,
    paymentMethod: 'cash',
    amountTendered: 5000,
    changeDue: 870,
    orderType: 'retail',
    tableNumber: '',
    customerName: 'Ali Khan',
    status: 'completed',
    fbrStatus: 'pending',
    ...overrides,
  };
}

function extractPrintableAsciiLines(bytes: Uint8Array): string[] {
  const lines: string[] = [];
  let current = '';
  let i = 0;

  while (i < bytes.length) {
    const b = bytes[i];
    // Skip ESC sequences (ESC @, ESC M n, ESC t n, ESC a n, ESC E n)
    if (b === 0x1b) {
      const cmd = bytes[i + 1];
      if (cmd === 0x40) {
        i += 2;
      } else {
        i += 3;
      }
      continue;
    }
    // Skip GS sequences (GS ! n, GS V B n, GS ( k pL pH ...)
    if (b === 0x1d) {
      const cmd = bytes[i + 1];
      if (cmd === 0x28 && bytes[i + 2] === 0x6b) {
        const pL = bytes[i + 3] ?? 0;
        const pH = bytes[i + 4] ?? 0;
        const len = pL + (pH << 8);
        i += 5 + len;
      } else if (cmd === 0x56 && (bytes[i + 2] === 0x41 || bytes[i + 2] === 0x42)) {
        i += 4;
      } else {
        i += 3;
      }
      continue;
    }
    if (b === 0x0a) {
      lines.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (b >= 0x20 && b <= 0x7e) {
      current += String.fromCharCode(b);
    }
    i += 1;
  }
  if (current) lines.push(current);
  return lines;
}

describe('ESC/POS receipt builder & QZ Tray integration (BlackCopper BC-100AC)', () => {
  it('initializes in top-aligned standard mode, uses 48 chars/line, feeds 3 lines, and sends cut command', () => {
    const bytes = buildEscPosReceiptBytes(makeSale(), makeStore(), {
      columns: THERMAL_80MM_COLUMNS,
      feedLinesAfter: 3,
    });

    // Starts with ESC @ (init), ESC M 0 (Font A / 48 cols on 576 dots), ESC t 0
    expect(Array.from(bytes.slice(0, 8))).toEqual([
      ...ESCPOS_CMD.INIT,
      ...ESCPOS_CMD.FONT_A,
      ...ESCPOS_CMD.CODEPAGE_PC437,
    ]);

    // Must not use page mode (ESC L) or fixed page-length (ESC C) commands
    for (let i = 0; i < bytes.length - 1; i++) {
      if (bytes[i] === 0x1b) {
        expect(bytes[i + 1]).not.toBe(0x4c); // ESC L (page mode)
        expect(bytes[i + 1]).not.toBe(0x43); // ESC C (fixed page lines)
      }
    }

    // Ends with 3 LF bytes followed immediately by GS V B 0 (cut)
    const tail = Array.from(bytes.slice(-7));
    expect(tail).toEqual([0x0a, 0x0a, 0x0a, ...ESCPOS_CMD.CUT_PARTIAL_FEED_ZERO]);

    // Every printable line respects the 48-character column width
    const lines = extractPrintableAsciiLines(bytes);
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(48);
    }

    const joined = lines.join('\n');
    expect(joined).toContain('BazaarFlow Thermal Mart');
    expect(joined).toContain('-'.repeat(48));
    expect(joined).toContain('='.repeat(48));
    expect(joined).toContain('INV-2026-0099');
    expect(joined).toContain('Basmati Rice 5kg');
    expect(joined).toContain('Note: Sealed bag');
    expect(joined).toContain('GRAND TOTAL');
    expect(joined).toContain('Cash Received');
    expect(joined).toContain('Change / Return');
    expect(joined).toContain('FBR Fiscal Sync Pending');
    expect(joined).toContain('Thanks for shopping!');
  });

  it('includes native GS ( k QR payload when FBR invoice number is present', () => {
    const bytes = buildEscPosReceiptBytes(
      makeSale({
        fbrInvoiceNumber: 'FBR-123456-20261212',
        fbrQrData: 'https://fbr.gov.pk/verify?inv=FBR-123456-20261212',
        fbrStatus: 'verified',
      }),
      makeStore()
    );

    const lines = extractPrintableAsciiLines(bytes);
    const joined = lines.join('\n');
    expect(joined).toContain('FBR POS VERIFIED INVOICE');
    expect(joined).toContain('FBR-123456-20261212');
    expect(joined).toContain('Verify via FBR Tax Asaan App');

    // Verify GS ( k QR command bytes appear in the payload
    let hasQrCommand = false;
    for (let i = 0; i < bytes.length - 3; i++) {
      if (bytes[i] === 0x1d && bytes[i + 1] === 0x28 && bytes[i + 2] === 0x6b) {
        hasQrCommand = true;
        break;
      }
    }
    expect(hasQrCommand).toBe(true);
  });

  it('connects to QZ Tray, resolves BlackCopper BC-100AC, and sends hex raw ESC/POS commands', async () => {
    const mockPrint = vi.fn().mockResolvedValue(undefined);
    const mockConfigCreate = vi.fn((printer) => ({ printer }));
    const mockConnect = vi.fn().mockResolvedValue(undefined);
    const mockClient: QzClientLike = {
      websocket: {
        isActive: () => false,
        connect: mockConnect,
      },
      printers: {
        find: vi.fn().mockResolvedValue(['Microsoft Print to PDF', 'BlackCopper BC-100AC']),
      },
      configs: {
        create: mockConfigCreate,
      },
      print: mockPrint,
      security: {
        setCertificatePromise: vi.fn(),
        setSignaturePromise: vi.fn(),
      },
    };

    const result = await printReceiptWithQzTray(makeSale(), makeStore(), {
      qzClient: mockClient,
    });

    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockConfigCreate).toHaveBeenCalledWith(BLACKCOPPER_PRINTER_NAME);
    expect(mockPrint).toHaveBeenCalledTimes(1);
    const [, data] = mockPrint.mock.calls[0] as [unknown, Array<Record<string, unknown>>];
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      type: 'raw',
      format: 'command',
      flavor: 'hex',
    });
    expect(String(data[0].data).endsWith('0a0a0a1d564200')).toBe(true);
    expect(result.printerName).toBe(BLACKCOPPER_PRINTER_NAME);
    expect(result.columns).toBe(48);
  });

  it('auto-detects Windows driver name "BlackCopper 80mm Series(1)" without renaming', async () => {
    const mockPrint = vi.fn().mockResolvedValue(undefined);
    const mockConfigCreate = vi.fn((printer) => ({ printer }));
    const mockClient: QzClientLike = {
      websocket: {
        isActive: () => true,
        connect: vi.fn(),
      },
      printers: {
        find: vi.fn().mockResolvedValue([
          'HP LaserJet Professional P 1102w_1',
          'BlackCopper 80mm Series(1)',
          'Microsoft XPS Document Writer',
        ]),
      },
      configs: {
        create: mockConfigCreate,
      },
      print: mockPrint,
    };

    const result = await printReceiptWithQzTray(makeSale(), makeStore(), {
      qzClient: mockClient,
    });

    expect(mockConfigCreate).toHaveBeenCalledWith('BlackCopper 80mm Series(1)');
    expect(result.printerName).toBe('BlackCopper 80mm Series(1)');
    expect(result.columns).toBe(48);
  });

  it('throws clear QZ_NOT_RUNNING error when QZ Tray is not running', async () => {
    const mockClient: QzClientLike = {
      websocket: {
        isActive: () => false,
        connect: vi.fn().mockRejectedValue(new Error('Unable to establish connection with QZ')),
      },
      printers: { find: vi.fn() },
      configs: { create: vi.fn() },
      print: vi.fn(),
    };

    await expect(
      printReceiptWithQzTray(makeSale(), makeStore(), { qzClient: mockClient })
    ).rejects.toMatchObject({
      name: 'QzTrayPrintError',
      code: 'QZ_NOT_RUNNING',
    } satisfies Partial<QzTrayPrintError>);
  });

  it('throws clear PRINTER_NOT_FOUND error when BlackCopper BC-100AC is not installed', async () => {
    const mockClient: QzClientLike = {
      websocket: {
        isActive: () => true,
        connect: vi.fn(),
      },
      printers: {
        find: vi.fn().mockResolvedValue(['Microsoft Print to PDF']),
      },
      configs: { create: vi.fn() },
      print: vi.fn(),
    };

    await expect(
      printReceiptWithQzTray(makeSale(), makeStore(), { qzClient: mockClient })
    ).rejects.toMatchObject({
      name: 'QzTrayPrintError',
      code: 'PRINTER_NOT_FOUND',
    } satisfies Partial<QzTrayPrintError>);
  });

  it('wires "Print Receipt" in PrintModal directly to QZ Tray ESC/POS with setup steps and no PDF fallback', () => {
    expect(QZ_TRAY_SETUP_STEPS.length).toBeGreaterThanOrEqual(4);

    const printModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/PrintModal.tsx'),
      'utf8'
    );

    expect(printModalSrc).toContain("'Print Receipt'");
    expect(printModalSrc).toContain('printReceiptWithQzTray(');
    expect(printModalSrc).toContain('QZ_TRAY_SETUP_STEPS');
    expect(printModalSrc).not.toContain('printReceiptViaHiddenIframe');

    const handlePrintStart = printModalSrc.indexOf('const handlePrint = async () =>');
    const handlePrintEnd = printModalSrc.indexOf('const isProformaReceipt =', handlePrintStart);
    const handlePrintBody = printModalSrc.slice(handlePrintStart, handlePrintEnd);
    expect(handlePrintBody).not.toContain('generateReceiptPdfFile');
    expect(handlePrintBody).not.toContain('triggerPdfDownload');
  });
});
