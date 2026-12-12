import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Sale, StoreConfig } from '../../types';
import {
  buildThermalReceiptHtml,
  injectThermalPageSizeStyle,
} from '../thermalPrintIframe';

function makeStore(): StoreConfig {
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
  };
}

function makeSale(): Sale {
  return {
    id: 'sale_bc100ac',
    ownerId: 'owner_1',
    storeId: 'store_1',
    invoiceNumber: 'INV-2026-0099',
    dateKey: '2026-12-12',
    items: [
      {
        productId: 'p1',
        name: 'Basmati Rice 5kg',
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
  };
}

describe('80mm Thermal HTML iframe receipt (BlackCopper BC-100AC / 72mm printable)', () => {
  it('enforces 72mm width, top-aligned layout, no min-height, black-only text, and >= 9pt fonts', () => {
    const html = buildThermalReceiptHtml(makeSale(), makeStore(), {
      paperWidth: '80mm',
    });

    expect(html).toContain('width: 72mm !important;');
    expect(html).toContain('width: 72mm;');
    expect(html).toContain('margin: 0 !important;');
    expect(html).toContain('padding: 0 !important;');
    expect(html).toContain('height: auto !important;');
    expect(html).toContain('min-height: 0 !important;');
    expect(html).toContain('vertical-align: top;');
    expect(html).toContain('break-inside: avoid;');
    expect(html).toContain('page-break-inside: avoid;');

    // Black text only: must use #000000 and must NOT contain grey or orange colors
    expect(html).toContain('color: #000000 !important;');
    expect(html).not.toMatch(/slate|amber|orange|#64748b|#475569|#b45309|rgb\(100|rgb\(180/i);

    // Every CSS font-size in the receipt HTML must be >= 9pt
    const fontSizes = Array.from(html.matchAll(/font-size:\s*([\d.]+)pt/g)).map((m) =>
      Number(m[1])
    );
    expect(fontSizes.length).toBeGreaterThan(0);
    for (const pt of fontSizes) {
      expect(pt).toBeGreaterThanOrEqual(9);
    }

    // Escaped content renders properly
    expect(html).toContain('BazaarFlow Thermal Mart');
    expect(html).toContain('INV-2026-0099');
    expect(html).toContain('Basmati Rice 5kg');
    expect(html).toContain('FBR Fiscal Sync Pending');
  });

  it('injects @page { size: 80mm <measuredHeight>mm; margin: 0; } cleanly', () => {
    const appended: Array<{ id?: string; textContent?: string }> = [];
    const fakeDoc = {
      getElementById: () => null,
      createElement: () => ({ id: '', textContent: '' }),
      head: {
        appendChild: (node: { id?: string; textContent?: string }) => {
          appended.push(node);
        },
      },
    } as unknown as Document;

    injectThermalPageSizeStyle(fakeDoc, 80, 142);

    expect(appended).toHaveLength(1);
    expect(appended[0].textContent).toContain('@page { size: 80mm 142mm; margin: 0; }');
  });

  it('wires "Print Receipt" in PrintModal to hidden iframe HTML printing without PDF fallback', () => {
    const printModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/PrintModal.tsx'),
      'utf8'
    );

    expect(printModalSrc).toContain("'Print Receipt'");
    expect(printModalSrc).toContain('printReceiptViaHiddenIframe(');

    // Ensure handlePrint does not fall back to generateReceiptPdfFile when printing fails
    const handlePrintStart = printModalSrc.indexOf('const handlePrint = async () =>');
    const handlePrintEnd = printModalSrc.indexOf('const isProformaReceipt =', handlePrintStart);
    const handlePrintBody = printModalSrc.slice(handlePrintStart, handlePrintEnd);
    expect(handlePrintBody).not.toContain('generateReceiptPdfFile');
    expect(handlePrintBody).not.toContain('triggerPdfDownload');
  });
});
