import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Sale, SaleItem, StoreConfig } from '../../types';
import { generateReceiptPdfFile } from '../receiptPdf';

const PT_PER_MM = 72 / 25.4;

function makeStore(overrides: Partial<StoreConfig> = {}): StoreConfig {
  return {
    id: 'store_1',
    ownerId: 'owner_1',
    name: 'BazaarFlow Mart',
    businessType: 'retail',
    logoDataUrl: '',
    primaryColor: '#0F766E',
    accentColor: '#0D9488',
    currency: 'PKR',
    taxRate: 0,
    address: 'Main Boulevard, Lahore',
    phone: '0300-1234567',
    receiptFooter: 'Thank you!',
    ...overrides,
  };
}

function makeItem(index: number): SaleItem {
  return {
    productId: `prod_${index}`,
    name: `Product Item #${index + 1}`,
    quantity: 1,
    unitPrice: 150,
    costPrice: 100,
    lineTotal: 150,
    sku: `SKU-${index + 1}`,
    barcode: `8960000000${String(index + 1).padStart(3, '0')}`,
  };
}

function makeSale(itemCount: number, overrides: Partial<Sale> = {}): Sale {
  const items = Array.from({ length: itemCount }, (_, idx) => makeItem(idx));
  const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0);
  return {
    id: `sale_${itemCount}`,
    ownerId: 'owner_1',
    storeId: 'store_1',
    invoiceNumber: `INV-2026-${String(itemCount).padStart(4, '0')}`,
    dateKey: '2026-12-11',
    items,
    itemCount,
    subtotal,
    discount: 0,
    taxRate: 0,
    taxAmount: 0,
    total: subtotal,
    totalCost: itemCount * 100,
    profit: itemCount * 50,
    paymentMethod: 'cash',
    amountTendered: subtotal,
    changeDue: 0,
    orderType: 'retail',
    tableNumber: '',
    customerName: '',
    status: 'completed',
    ...overrides,
  };
}

function extractMediaBoxes(pdfText: string): Array<{ widthMm: number; heightMm: number }> {
  const regex = /\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g;
  const boxes: Array<{ widthMm: number; heightMm: number }> = [];
  let match: RegExpExecArray | null = regex.exec(pdfText);
  while (match !== null) {
    boxes.push({
      widthMm: Number(match[1]) / PT_PER_MM,
      heightMm: Number(match[2]) / PT_PER_MM,
    });
    match = regex.exec(pdfText);
  }
  return boxes;
}

describe('Receipt PDF thermal 80mm / 72mm printable & auto-height layout', () => {
  it('sets 80mm width (72mm printable) and fits compact receipt height dynamically without A4 sizing', async () => {
    const store = makeStore({ address: '', phone: '' });
    const compactSale = makeSale(1);

    const result = await generateReceiptPdfFile(compactSale, store, '80mm');

    expect(result.pageWidthMm).toBe(80);
    expect(result.printableWidthMm).toBe(72);
    expect(result.pageHeightMm).toBeGreaterThanOrEqual(36);
    expect(result.pageHeightMm).toBeLessThan(120);

    const pdfText = await result.blob.text();
    const boxes = extractMediaBoxes(pdfText);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].widthMm).toBeCloseTo(80, 1);
    expect(boxes[0].heightMm).toBeCloseTo(result.pageHeightMm, 1);
    expect(boxes[0].heightMm).not.toBeCloseTo(297, 0);
    expect(pdfText).toContain('/Count 1');
  });

  it('never swaps 80mm width and height when content height is smaller than 80mm and scales monotonically with items', async () => {
    const store = makeStore({ address: '', phone: '', receiptFooter: 'Thanks' });
    const minimalSale = makeSale(0);
    const fiveItemSale = makeSale(5);

    const minimalResult = await generateReceiptPdfFile(minimalSale, store, '80mm');
    const fiveItemResult = await generateReceiptPdfFile(fiveItemSale, store, '80mm');

    expect(minimalResult.pageWidthMm).toBe(80);
    expect(minimalResult.printableWidthMm).toBe(72);
    expect(minimalResult.pageHeightMm).toBeLessThan(80);
    expect(fiveItemResult.pageHeightMm).toBeGreaterThan(minimalResult.pageHeightMm);

    const pdfText = await minimalResult.blob.text();
    const boxes = extractMediaBoxes(pdfText);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].widthMm).toBeCloseTo(80, 1);
    expect(boxes[0].heightMm).toBeCloseTo(minimalResult.pageHeightMm, 1);
  });

  it('grows continuously beyond A4 height (297mm) on long multi-item receipts as a single continuous page', async () => {
    const store = makeStore();
    const longSale = makeSale(45);

    const result = await generateReceiptPdfFile(longSale, store, '80mm');

    expect(result.pageWidthMm).toBe(80);
    expect(result.printableWidthMm).toBe(72);
    expect(result.pageHeightMm).toBeGreaterThan(297);

    const pdfText = await result.blob.text();
    const boxes = extractMediaBoxes(pdfText);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].widthMm).toBeCloseTo(80, 1);
    expect(boxes[0].heightMm).toBeCloseTo(result.pageHeightMm, 1);
    expect(pdfText).toContain('/Count 1');
  });

  it('starts content near top edge (y = 4mm) with no vertical centering or bottom alignment', async () => {
    const store = makeStore();
    const mediumSale = makeSale(4);

    const result = await generateReceiptPdfFile(mediumSale, store, '80mm');
    const pdfText = await result.blob.text();

    // First text draw coordinate in PDF space (origin bottom-left): y_pt = (pageHeightMm - 4) * PT_PER_MM
    const expectedTopBaselinePt = (result.pageHeightMm - 4) * PT_PER_MM;
    const textPosMatches = Array.from(pdfText.matchAll(/([\d.]+)\s+([\d.]+)\s+Td/g)).map((m) =>
      Number(m[2])
    );
    expect(textPosMatches.length).toBeGreaterThan(0);
    const highestBaselinePt = Math.max(...textPosMatches);
    // Highest baseline must be right at the 4mm top margin (not vertically centered mid-page)
    expect(highestBaselinePt).toBeGreaterThan(expectedTopBaselinePt - 2 * PT_PER_MM);
    expect(highestBaselinePt).toBeLessThanOrEqual(expectedTopBaselinePt + 0.5);
  });

  it('supports 58mm paper width cleanly with 51mm printable width', async () => {
    const store = makeStore();
    const sale = makeSale(2);

    const result = await generateReceiptPdfFile(sale, store, '58mm');

    expect(result.pageWidthMm).toBe(58);
    expect(result.printableWidthMm).toBe(51);

    const pdfText = await result.blob.text();
    const boxes = extractMediaBoxes(pdfText);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].widthMm).toBeCloseTo(58, 1);
    expect(boxes[0].heightMm).toBeCloseTo(result.pageHeightMm, 1);
  });

  it('configures browser print CSS and PrintModal for 80mm auto-height top-aligned printing', () => {
    const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    const printModal = fs.readFileSync(path.resolve(process.cwd(), 'src/components/PrintModal.tsx'), 'utf8');

    expect(indexCss).toContain('margin: 4mm;');
    expect(indexCss).toContain('width: 72mm !important;');
    expect(indexCss).toContain('max-width: 72mm !important;');
    expect(indexCss).toContain('.min-h-screen');
    expect(indexCss).toContain('min-height: 0 !important;');
    expect(indexCss).toContain('vertical-align: top !important;');

    expect(printModal).toContain("@page { size: ${paperWidth === '58mm' ? '58mm' : '80mm'} auto; margin: 4mm; }");
    expect(printModal).toContain('print:h-auto print:min-h-0');
    expect(printModal).toContain('print:m-0 print:my-0');
  });
});
