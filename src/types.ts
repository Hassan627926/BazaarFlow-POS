import type { Timestamp } from 'firebase/firestore';

export type BusinessType = 'retail' | 'restaurant';
export type PaymentMethod = 'cash' | 'card' | 'bank_qr' | 'split' | 'credit';

export interface PaymentSplit {
  cash?: number;
  card?: number;
  bank_qr?: number;
}
export type OrderType = 'retail' | 'dine_in' | 'takeaway' | 'delivery';
export type SaleStatus = 'completed' | 'voided';
export type StockReason =
  | 'restock'
  | 'sale'
  | 'void_restore'
  | 'return_restore'
  | 'damage'
  | 'adjustment';
export type FbrEnvironment = 'sandbox' | 'production';
export type FbrSyncStatus = 'not_required' | 'pending' | 'verified' | 'failed';
export type DigitalWalletProvider = 'jazzcash' | 'easypaisa' | 'bank_qr';
export type WalletEnvironment = 'sandbox' | 'production';
export type DigitalPaymentStatus = 'pending' | 'paid' | 'failed';
export type WalletGatewayMode = 'sandbox_simulated' | 'merchant_qr_manual' | 'live_gateway';

export interface WalletTransaction {
  txnRef: string;
  provider: 'jazzcash' | 'easypaisa';
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  storeId: string;
  storeName: string;
  saleId?: string;
  amount: number;
  currency: string;
  tillOrStoreId: string;
  accountNumber: string;
  payerMobile?: string;
  invoiceHint?: string;
  status: DigitalPaymentStatus;
  qrData: string;
  createdByUid?: string;
  amountMismatchWarning?: boolean;
  mismatchDetails?: string;
  lastGatewayCode?: string;
  createdAt?: Timestamp | string | null;
  updatedAt?: Timestamp | string | null;
  paidAt?: Timestamp | string | null;
}

export type PlanTier =
  | 'trial'
  | 'offline_starter'
  | 'online_standard'
  | 'multi_counter'
  | 'enterprise';

export type SubscriptionStatus = 'trial' | 'active' | 'suspended';

export type AppTab =
  | 'billing'
  | 'waiter'
  | 'kot_queue'
  | 'inventory'
  | 'barcodes'
  | 'sales'
  | 'customers'
  | 'suppliers'
  | 'cash_expenses'
  | 'employees'
  | 'analytics'
  | 'settings'
  | 'super_admin';

export const BLUEPRINT_LIMITS = {
  STORE_NAME_MAX: 80,
  LOGO_DATA_URL_MAX: 120000,
  CURRENCY_MAX: 10,
  TAX_RATE_MAX: 50,
  SERVICE_CHARGE_MAX: 30,
  DELIVERY_FEE_MAX: 100000,
  TOKEN_NUMBER_MAX: 99999,
  TABLE_COUNT_DEFAULT: 12,
  TABLE_COUNT_MAX: 60,
  ADDRESS_MAX: 200,
  CUSTOMER_ADDRESS_MAX: 220,
  PHONE_MAX: 32,
  RECEIPT_FOOTER_MAX: 180,
  PRODUCT_NAME_MAX: 100,
  SKU_MAX: 40,
  BARCODE_MAX: 48,
  CATEGORY_MAX: 50,
  UNIT_MAX: 20,
  INVOICE_MAX: 40,
  TABLE_MAX: 20,
  CUSTOMER_NAME_MAX: 80,
  SUPPLIER_NAME_MAX: 80,
  BILL_NUMBER_MAX: 40,
  EMPLOYEE_NAME_MAX: 80,
  EMPLOYEE_ROLE_MAX: 40,
  EMPLOYEE_CNIC_MAX: 32,
  EMPLOYEE_SHIFT_MAX: 40,
  EMPLOYEE_NOTES_MAX: 160,
  EMPLOYEE_EMAIL_MAX: 120,
  STOCK_NOTE_MAX: 160,
  VARIANT_NAME_MAX: 30,
  KITCHEN_NOTE_MAX: 100,
  VARIANTS_MAX: 24,
  SALE_ITEMS_MAX: 100,
  BILLING_NOTES_MAX: 240,
  EXPENSE_CATEGORY_MAX: 50,
  EXPENSE_TITLE_MAX: 100,
  EXPENSE_PAID_TO_MAX: 80,
  EXPENSE_NOTE_MAX: 160,
  SHIFT_STAFF_MAX: 80,
  SHIFT_NOTE_MAX: 240,
  LEDGER_NOTE_MAX: 160,
  FBR_POS_ID_MAX: 32,
  FBR_NTN_MAX: 24,
  FBR_STRN_MAX: 24,
  FBR_BRANCH_MAX: 40,
  FBR_INVOICE_MAX: 64,
  FBR_QR_MAX: 512,
  FBR_ERROR_MAX: 200,
  FBR_REPORTED_AT_MAX: 64,
  WALLET_TILL_ID_MAX: 40,
  WALLET_ACCOUNT_MAX: 32,
  DIGITAL_TXN_REF_MAX: 64,
  DIGITAL_MOBILE_MAX: 24,
  DIGITAL_PAID_AT_MAX: 64,
  VOID_REASON_MAX: 200,
  RETURN_REASON_MAX: 200,
  CREDIT_NOTE_NUMBER_MAX: 40,
  AUDIT_ACTOR_NAME_MAX: 80,
  AUDIT_NOTE_MAX: 400,
  HEX_COLOR_REGEX: /^#[0-9a-fA-F]{6}$/,
  ID_REGEX: /^[a-zA-Z0-9_\-]+$/,
} as const;

export interface StoreConfig {
  id: string;
  ownerId: string;
  name: string;
  businessType: BusinessType;
  logoDataUrl: string;
  primaryColor: string;
  accentColor: string;
  currency: string;
  taxRate: number;
  tableCount?: number;
  serviceChargeRate?: number;
  defaultDeliveryFee?: number;
  address: string;
  phone: string;
  receiptFooter: string;
  ownerEmail?: string;
  planTier?: PlanTier;
  subscriptionStatus?: SubscriptionStatus;
  subscriptionExpiresAt?: Timestamp | null;
  trialStartedAt?: Timestamp | null;
  maxWaiters?: number;
  maxCounters?: number;
  allowWaiterApp?: boolean;
  allowCloudSync?: boolean;
  monthlyFeePkr?: number;
  billingNotes?: string;
  fbrEnabled?: boolean;
  fbrEnvironment?: FbrEnvironment;
  fbrPosId?: string;
  fbrNtn?: string;
  fbrStrn?: string;
  fbrBranchCode?: string;
  walletEnabled?: boolean;
  walletEnvironment?: WalletEnvironment;
  jazzcashEnabled?: boolean;
  jazzcashTillId?: string;
  jazzcashAccountNumber?: string;
  easypaisaEnabled?: boolean;
  easypaisaStoreId?: string;
  easypaisaAccountNumber?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface ProductVariant {
  id: string;
  name: string;
  sku?: string;
  barcode?: string;
  price: number;
  costPrice?: number;
  stock?: number;
  minStock?: number;
}

export interface Product {
  id: string;
  ownerId: string;
  storeId: string;
  name: string;
  sku: string;
  barcode: string;
  category: string;
  costPrice: number;
  sellingPrice: number;
  stock: number;
  minStock: number;
  unit: string;
  trackStock?: boolean;
  variants?: ProductVariant[];
  active: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface SaleItem {
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  note?: string;
  quantity: number;
  unitPrice: number;
  costPrice: number;
  lineTotal: number;
  sku: string;
  barcode: string;
}

export interface Sale {
  id: string;
  ownerId: string;
  storeId: string;
  invoiceNumber: string;
  dateKey: string;
  items: SaleItem[];
  itemCount: number;
  subtotal: number;
  discount: number;
  serviceChargeRate?: number;
  serviceChargeAmount?: number;
  deliveryFee?: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  totalCost: number;
  profit: number;
  tokenNumber?: number;
  paymentMethod: PaymentMethod;
  paymentSplit?: PaymentSplit;
  creditPaidAmount?: number;
  creditBalanceAdded?: number;
  creditInitialMethod?: ExpensePaymentMethod;
  amountTendered: number;
  changeDue: number;
  orderType: OrderType;
  tableNumber: string;
  customerId?: string;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  employeeId?: string;
  employeeName?: string;
  settledBy?: 'counter' | 'waiter_mobile';
  status: SaleStatus;
  voidReason?: string;
  voidedByUid?: string;
  voidedByName?: string;
  voidedAt?: Timestamp | null;
  fbrStatus?: FbrSyncStatus;
  fbrInvoiceNumber?: string;
  fbrQrData?: string;
  fbrEnvironment?: FbrEnvironment;
  fbrError?: string;
  fbrReportedAt?: string;
  fbrVoidStatus?: FbrSyncStatus;
  fbrVoidError?: string;
  digitalProvider?: DigitalWalletProvider;
  digitalTxnRef?: string;
  digitalPaymentStatus?: DigitalPaymentStatus;
  digitalPayerMobile?: string;
  digitalPaidAt?: string;
  clientSaleId?: string;
  syncSource?: 'server' | 'offline_outbox';
  returnedQtyByKey?: Record<string, number>;
  totalReturnedAmount?: number;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type ReturnMethod = 'cash' | 'credit_note' | 'udhaar_adjust' | 'exchange_net';

export interface ReturnItem {
  lineKey: string;
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  note?: string;
  originalQty: number;
  returnQty: number;
  unitPrice: number;
  costPrice: number;
  lineRefundSubtotal: number;
  lineRefundDiscount: number;
  lineRefundTax: number;
  lineRefundTotal: number;
  sku: string;
  barcode: string;
}

export type ExchangeReplacementItem = SaleItem;

export interface ReturnRecord {
  id: string;
  storeId: string;
  ownerId: string;
  creditNoteNumber: string;
  originalSaleId: string;
  originalInvoiceNumber: string;
  dateKey: string;
  items: ReturnItem[];
  exchangeItems?: ExchangeReplacementItem[];
  refundSubtotal: number;
  refundDiscount: number;
  refundTax: number;
  refundTotal: number;
  returnCostTotal: number;
  exchangeNewSubtotal?: number;
  exchangeNewTax?: number;
  exchangeNewTotal?: number;
  exchangeNewCostTotal?: number;
  netExchangeDelta?: number;
  exchangeNetMethod?: ExpensePaymentMethod;
  replacementSaleId?: string;
  refundMethod: ReturnMethod;
  creditReversed?: number;
  cashRefundedAmount?: number;
  creditNoteAmount?: number;
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  reason: string;
  employeeId?: string;
  employeeName?: string;
  actorUid: string;
  fbrStatus?: FbrSyncStatus;
  fbrCreditNoteNumber?: string;
  fbrQrData?: string;
  fbrEnvironment?: FbrEnvironment;
  fbrError?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type AuditAction = 'sale_void' | 'sale_return';

export interface AuditLog {
  id: string;
  ownerId: string;
  storeId: string;
  action: AuditAction;
  targetCollection: 'sales' | 'returns';
  targetId: string;
  invoiceNumber?: string;
  reason: string;
  actorUid: string;
  actorName: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  note?: string;
  createdAt?: Timestamp | null;
}

export interface StockLog {
  id: string;
  ownerId: string;
  storeId: string;
  productId: string;
  productName: string;
  variantId?: string;
  variantName?: string;
  change: number;
  previousStock: number;
  newStock: number;
  reason: StockReason;
  note: string;
  createdAt?: Timestamp | null;
}

export interface TableSession {
  id: string;
  ownerId: string;
  storeId: string;
  tableNumber: string;
  status: 'occupied';
  items: SaleItem[];
  itemCount: number;
  subtotal: number;
  totalCost: number;
  customerName: string;
  employeeId?: string;
  employeeName?: string;
  tokenNumber?: number;
  version?: number;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface Customer {
  id: string;
  ownerId: string;
  storeId: string;
  name: string;
  phone: string;
  phoneDigits: string;
  address: string;
  orderCount: number;
  creditBalance?: number;
  totalCreditIssued?: number;
  totalCreditPaid?: number;
  creditLimit?: number;
  notes?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type CustomerLedgerType =
  | 'credit_sale'
  | 'payment'
  | 'opening_balance'
  | 'adjustment';

export interface CustomerLedgerEntry {
  id: string;
  ownerId: string;
  storeId: string;
  customerId: string;
  customerName: string;
  customerPhone: string;
  dateKey: string;
  type: CustomerLedgerType;
  amount: number;
  balanceAfter: number;
  paymentMethod?: ExpensePaymentMethod;
  saleId?: string;
  invoiceNumber?: string;
  note: string;
  employeeId?: string;
  employeeName?: string;
  createdAt?: Timestamp | null;
}

export interface LockedEmployeeInfo {
  id: string;
  name: string;
}

export interface Employee {
  id: string;
  ownerId: string;
  storeId: string;
  name: string;
  role: string;
  phone: string;
  cnic: string;
  shift: string;
  notes: string;
  loginEmail?: string;
  waiterUid?: string;
  mobileAccess?: boolean;
  canEditOrders?: boolean;
  canPrintKot?: boolean;
  canViewPrices?: boolean;
  canSettleBills?: boolean;
  counterUid?: string;
  counterAccess?: boolean;
  canVoidBills?: boolean;
  canManageDrawer?: boolean;
  canManageCustomers?: boolean;
  active: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface CounterAccess {
  id: string;
  ownerId: string;
  storeId: string;
  storeName: string;
  businessType: BusinessType;
  employeeId: string;
  employeeName: string;
  role: string;
  counterEmail: string;
  counterUid?: string;
  canVoidBills?: boolean;
  canManageDrawer?: boolean;
  canManageCustomers?: boolean;
  active: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface WaiterAccess {
  id: string;
  ownerId: string;
  storeId: string;
  storeName: string;
  employeeId: string;
  employeeName: string;
  role: string;
  waiterEmail: string;
  waiterUid?: string;
  canEditOrders?: boolean;
  canPrintKot?: boolean;
  canViewPrices?: boolean;
  canSettleBills?: boolean;
  active: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type KotTicketKind = 'new' | 'addon' | 'revised' | 'reprint';
export type KotTicketStatus = 'pending' | 'printed';
export type KotKitchenStatus = 'preparing' | 'ready' | 'served';

export interface KotTicket {
  id: string;
  ownerId: string;
  storeId: string;
  ticketNumber: string;
  tokenNumber?: number;
  tableNumber: string;
  orderType: OrderType;
  ticketKind: KotTicketKind;
  items: SaleItem[];
  itemCount: number;
  changeNotes?: string[];
  customerName: string;
  employeeId?: string;
  employeeName?: string;
  source: 'waiter_mobile' | 'counter';
  status: KotTicketStatus;
  kitchenStatus?: KotKitchenStatus;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface CounterPrintJob {
  id: string;
  ownerId: string;
  storeId: string;
  jobType: 'receipt' | 'kot';
  paperWidth: '80mm' | '58mm';
  isProforma?: boolean;
  isAddOn?: boolean;
  isRevised?: boolean;
  changeNotes?: string[];
  kotId?: string;
  invoiceNumber: string;
  dateKey: string;
  orderType: OrderType;
  tableNumber: string;
  tokenNumber?: number;
  items: SaleItem[];
  itemCount: number;
  subtotal: number;
  discount: number;
  serviceChargeRate?: number;
  serviceChargeAmount?: number;
  deliveryFee?: number;
  taxRate: number;
  taxAmount: number;
  total: number;
  paymentMethod: PaymentMethod;
  paymentSplit?: PaymentSplit;
  amountTendered: number;
  changeDue: number;
  customerName: string;
  customerPhone?: string;
  customerAddress?: string;
  employeeId?: string;
  employeeName?: string;
  requestedByUid: string;
  requestedByName: string;
  source: 'waiter_mobile' | 'counter';
  status: 'pending' | 'printed';
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type ExpensePaymentMethod = 'cash' | 'card' | 'bank_qr';

export interface Expense {
  id: string;
  ownerId: string;
  storeId: string;
  dateKey: string;
  category: string;
  title: string;
  amount: number;
  paymentMethod: ExpensePaymentMethod;
  paidTo?: string;
  note: string;
  employeeId?: string;
  employeeName?: string;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type CashShiftStatus = 'open' | 'closed';

export interface CashShift {
  id: string;
  ownerId: string;
  storeId: string;
  dateKey: string;
  status: CashShiftStatus;
  openedBy: string;
  closedBy?: string;
  openingCash: number;
  cashSalesTotal: number;
  cashRecoveriesTotal?: number;
  cashReturnsTotal?: number;
  cashExchangeInTotal?: number;
  cashExpensesTotal: number;
  cashSupplierPaidTotal?: number;
  cashInAdjustments: number;
  cashOutAdjustments: number;
  expectedClosingCash: number;
  actualClosingCash: number;
  difference: number;
  notes: string;
  openedAt?: Timestamp | null;
  closedAt?: Timestamp | null;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface Supplier {
  id: string;
  ownerId: string;
  storeId: string;
  name: string;
  contactPerson: string;
  phone: string;
  address: string;
  notes?: string;
  payableBalance: number;
  totalPurchased: number;
  totalPaid: number;
  billCount: number;
  active: boolean;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export interface PurchaseBillItem {
  productId?: string;
  variantId?: string;
  variantName?: string;
  name: string;
  sku?: string;
  unit: string;
  quantity: number;
  unitCost: number;
  lineTotal: number;
  stockUpdated?: boolean;
}

export type PurchaseBillStatus = 'recorded' | 'voided';

export interface PurchaseBill {
  id: string;
  ownerId: string;
  storeId: string;
  billNumber: string;
  dateKey: string;
  supplierId: string;
  supplierName: string;
  supplierPhone?: string;
  items: PurchaseBillItem[];
  itemCount: number;
  subtotal: number;
  discount: number;
  otherCharges: number;
  total: number;
  paidAmount: number;
  balanceDue: number;
  paymentMethod: ExpensePaymentMethod | 'credit';
  initialPaymentMethod?: ExpensePaymentMethod;
  stockSynced: boolean;
  note: string;
  status: PurchaseBillStatus;
  createdAt?: Timestamp | null;
  updatedAt?: Timestamp | null;
}

export type SupplierPaymentType =
  | 'purchase_bill'
  | 'payment'
  | 'opening_balance'
  | 'adjustment';

export interface SupplierPayment {
  id: string;
  ownerId: string;
  storeId: string;
  supplierId: string;
  supplierName: string;
  dateKey: string;
  type: SupplierPaymentType;
  amount: number;
  balanceAfter: number;
  paymentMethod?: ExpensePaymentMethod;
  billId?: string;
  billNumber?: string;
  note: string;
  employeeId?: string;
  employeeName?: string;
  createdAt?: Timestamp | null;
}

export interface CartItem {
  lineKey: string;
  product: Product;
  variant?: ProductVariant;
  note?: string;
  quantity: number;
}

export interface BarcodeLabelPrintItem {
  product: Product;
  variant?: ProductVariant;
  copies: number;
}

export type PrintJob =
  | {
      type: 'receipt';
      sale: Sale;
      isProforma?: boolean;
      printQueueId?: string;
      autoPrint?: boolean;
      initialPaperWidth?: '80mm' | '58mm';
    }
  | {
      type: 'kot';
      sale: Sale;
      isAddOn?: boolean;
      isRevised?: boolean;
      changeNotes?: string[];
      kotId?: string;
      printQueueId?: string;
      autoPrint?: boolean;
      initialPaperWidth?: '80mm' | '58mm';
    }
  | { type: 'barcodes'; labels: BarcodeLabelPrintItem[] }
  | {
      type: 'daily_report';
      dateKey: string;
      sales: Sale[];
      products: Product[];
      expenses?: Expense[];
      returns?: ReturnRecord[];
    }
  | {
      type: 'shift_report';
      shift: CashShift;
    }
  | {
      type: 'return_slip';
      returnRecord: ReturnRecord;
      originalSale?: Sale;
      initialPaperWidth?: '80mm' | '58mm';
    }
  | {
      type: 'udhaar_slip';
      customer: Customer;
      entry: CustomerLedgerEntry;
    }
  | {
      type: 'purchase_bill';
      bill: PurchaseBill;
    }
  | {
      type: 'supplier_slip';
      supplier: Supplier;
      entry: SupplierPayment;
    };
