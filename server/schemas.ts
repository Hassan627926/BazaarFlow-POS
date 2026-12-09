import { z } from 'zod';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

export const IdSchema = z
  .string()
  .trim()
  .min(1, 'Identifier is required.')
  .max(128, 'Identifier exceeds 128 characters.')
  .regex(SAFE_ID_REGEX, 'Identifier may only contain letters, numbers, underscores, and hyphens.');

export const PosIdSchema = z
  .string()
  .trim()
  .min(1, 'Enter a valid numeric or alphanumeric FBR POSID before testing.')
  .max(32, 'FBR POSID must be 32 characters or fewer.')
  .regex(SAFE_ID_REGEX, 'FBR POSID may only contain letters, numbers, hyphens, or underscores.');

export const TxnRefSchema = z
  .string()
  .trim()
  .min(4, 'Transaction reference is too short.')
  .max(64, 'Transaction reference exceeds 64 characters.')
  .regex(SAFE_ID_REGEX, 'Transaction reference contains invalid characters.');

export const FbrEnvironmentSchema = z.enum(['sandbox', 'production']).default('sandbox');
export const WalletEnvironmentSchema = z.enum(['sandbox', 'production']).default('sandbox');
export const WalletProviderSchema = z.enum(['jazzcash', 'easypaisa']);

export const FbrTestSchema = z.object({
  storeId: IdSchema,
  environment: FbrEnvironmentSchema.optional().default('sandbox'),
  posId: PosIdSchema,
});

export const FbrReportItemSchema = z
  .object({
    productId: z.string().trim().min(1).max(128).optional().default('item'),
    name: z.string().trim().min(1, 'Item name is required.').max(100),
    sku: z.string().trim().max(40).optional().default(''),
    barcode: z.string().trim().max(48).optional().default(''),
    quantity: z.number().finite().min(0.01, 'Quantity must be > 0.').max(100000),
    unitPrice: z.number().finite().min(0, 'Unit price cannot be negative.').max(100000000),
    lineTotal: z.number().finite().min(0, 'Line total cannot be negative.').max(100000000),
  })
  .superRefine((item, ctx) => {
    const expected = item.quantity * item.unitPrice;
    if (Math.abs(item.lineTotal - expected) > 0.05) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['lineTotal'],
        message: `Line total (${item.lineTotal}) does not match quantity * unitPrice (${expected.toFixed(2)}).`,
      });
    }
  });

export const FbrReportSchema = z.object({
  storeId: IdSchema,
  storeName: z.string().trim().min(1).max(80).optional().default('POS Store'),
  saleId: IdSchema,
  invoiceNumber: z.string().trim().min(1, 'invoiceNumber is required.').max(40),
  environment: FbrEnvironmentSchema.optional().default('sandbox'),
  posId: PosIdSchema,
  ntn: z.string().trim().max(24).optional().default(''),
  strn: z.string().trim().max(24).optional().default(''),
  branchCode: z.string().trim().max(40).optional().default(''),
  taxRate: z.number().finite().min(0).max(50).optional().default(0),
  taxAmount: z.number().finite().min(0).max(100000000).optional().default(0),
  subtotal: z.number().finite().min(0).max(100000000).optional().default(0),
  discount: z.number().finite().min(0).max(100000000).optional().default(0),
  total: z.number().finite().min(0).max(100000000).optional().default(0),
  paymentMethod: z
    .enum(['cash', 'card', 'bank_qr', 'split', 'credit'])
    .optional()
    .default('cash'),
  status: z.enum(['completed', 'voided']).optional().default('completed'),
  customerName: z.string().trim().max(80).optional().default(''),
  customerPhone: z.string().trim().max(32).optional().default(''),
  existingFbrInvoiceNumber: z.string().trim().max(64).optional().default(''),
  items: z
    .array(FbrReportItemSchema)
    .min(1, 'Invoice must include between 1 and 100 line items.')
    .max(100, 'Invoice must include between 1 and 100 line items.'),
});

export const WalletTestSchema = z
  .object({
    storeId: IdSchema,
    environment: WalletEnvironmentSchema.optional().default('sandbox'),
    jazzcashEnabled: z.boolean().optional().default(false),
    jazzcashTillId: z.string().trim().max(40).optional().default(''),
    jazzcashAccountNumber: z.string().trim().max(32).optional().default(''),
    easypaisaEnabled: z.boolean().optional().default(false),
    easypaisaStoreId: z.string().trim().max(40).optional().default(''),
    easypaisaAccountNumber: z.string().trim().max(32).optional().default(''),
  })
  .superRefine((data, ctx) => {
    if (!data.jazzcashEnabled && !data.easypaisaEnabled) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jazzcashEnabled'],
        message: 'Enable JazzCash or Easypaisa first before testing payment readiness.',
      });
      return;
    }
    if (data.jazzcashEnabled && !data.jazzcashTillId && !data.jazzcashAccountNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jazzcashTillId'],
        message: 'Enter JazzCash Till ID or Mobile Account # before testing.',
      });
    }
    if (data.easypaisaEnabled && !data.easypaisaStoreId && !data.easypaisaAccountNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['easypaisaStoreId'],
        message: 'Enter Easypaisa Store / Till ID or Mobile Account # before testing.',
      });
    }
  });

export const WalletInitiateSchema = z.object({
  provider: WalletProviderSchema,
  environment: WalletEnvironmentSchema.optional().default('sandbox'),
  storeId: IdSchema,
  storeName: z.string().trim().min(1).max(80).optional().default('POS Store'),
  amount: z
    .number()
    .finite()
    .positive('Bill amount must be greater than 0.')
    .max(100000000, 'Bill amount exceeds maximum allowed limit.'),
  currency: z.string().trim().min(1).max(10).optional().default('PKR'),
  tillOrStoreId: z.string().trim().max(40).optional().default(''),
  accountNumber: z.string().trim().max(32).optional().default(''),
  payerMobile: z.string().trim().max(24).optional().default(''),
  invoiceHint: z.string().trim().max(40).optional().default(''),
});

export const WalletVerifySchema = z.object({
  storeId: IdSchema,
  provider: WalletProviderSchema,
  environment: WalletEnvironmentSchema.optional().default('sandbox'),
  txnRef: TxnRefSchema,
  action: z
    .enum(['check', 'simulate_paid', 'simulate_failed', 'confirm_manual'])
    .optional()
    .default('check'),
  payerMobile: z.string().trim().max(24).optional().default(''),
  amount: z.number().finite().min(0).max(100000000).optional().default(0),
});

export function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return 'Invalid request payload.';
  const pathStr = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  return `${pathStr}${first.message}`;
}
