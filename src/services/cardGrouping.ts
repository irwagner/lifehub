import type { Transaction } from '../types/domain';
import {
  detectInstallmentKind,
  isTrackedInstallmentTransaction,
} from '../components/InstallmentsTabPanel';
import { round2 } from '../utils/format';

export interface CardBillGroup {
  key: string;
  label: string;
  issuer: string;
  items: Transaction[];
  totalAmount: number;
  paidAmount: number;
  pendingAmount: number;
  totalCount: number;
  paidCount: number;
  pendingCount: number;
  status: 'paid' | 'partial' | 'pending';
}

export interface GroupedMonthTransactions {
  cardGroups: CardBillGroup[];
  regularTransactions: Transaction[];
}

/**
 * Returns true if this installment was paid/moved into an earlier month than its original due_date.
 */
export function isAdvancedInstallment(
  tx: Pick<Transaction, 'installment_group_id' | 'date' | 'due_date'>,
): boolean {
  return Boolean(
    tx.installment_group_id &&
      tx.due_date &&
      tx.due_date.slice(0, 7) > tx.date.slice(0, 7),
  );
}

/**
 * Identifies whether a transaction belongs to a credit card bill group
 * (explicit `[Cartão]` / `[Cartão: Banco]` tag OR tracked card installment).
 * Avoids swallowing regular bank transfers/PIX that merely mention a bank name.
 */
export function extractCreditCardGroupInfo(
  tx: Pick<Transaction, 'type' | 'description' | 'notes' | 'installment_group_id' | 'installment_total'>,
): { key: string; label: string; issuer: string } | null {
  if (tx.type !== 'expense') return null;
  const notes = tx.notes ?? '';
  const hasExplicitCardTag = /\[cart[aã]o(?::\s*[^\]]+)?\]/i.test(notes);
  const tracked = isTrackedInstallmentTransaction(tx);
  if (!hasExplicitCardTag && !tracked) return null;

  const { kind, issuer } = detectInstallmentKind(tx);
  if (kind !== 'cartao') return null;

  const cleanIssuer = issuer.trim();
  if (cleanIssuer) {
    return {
      key: `card:${cleanIssuer.toLowerCase()}`,
      label: `Cartão (${cleanIssuer})`,
      issuer: cleanIssuer,
    };
  }
  return {
    key: 'card:__geral__',
    label: 'Cartão de Crédito',
    issuer: '',
  };
}

/**
 * Splits a list of month transactions into collapsible credit card groups (per bank/issuer)
 * and regular non-card transactions.
 */
export function groupMonthTransactionsByCard(
  transactions: Transaction[],
): GroupedMonthTransactions {
  const groupsMap = new Map<
    string,
    { key: string; label: string; issuer: string; items: Transaction[] }
  >();
  const regularTransactions: Transaction[] = [];

  for (const tx of transactions) {
    const cardInfo = extractCreditCardGroupInfo(tx);
    if (!cardInfo) {
      regularTransactions.push(tx);
      continue;
    }
    const existing = groupsMap.get(cardInfo.key);
    if (existing) {
      existing.items.push(tx);
    } else {
      groupsMap.set(cardInfo.key, {
        ...cardInfo,
        items: [tx],
      });
    }
  }

  const cardGroups: CardBillGroup[] = Array.from(groupsMap.values()).map((g) => {
    const sortedItems = [...g.items].sort((a, b) => {
      const byDate = a.date.localeCompare(b.date);
      if (byDate !== 0) return byDate;
      return a.description.localeCompare(b.description);
    });
    const paidItems = sortedItems.filter((t) => t.status === 'realized');
    const pendingItems = sortedItems.filter((t) => t.status !== 'realized');
    const totalAmount = round2(sortedItems.reduce((acc, t) => acc + t.amount, 0));
    const paidAmount = round2(paidItems.reduce((acc, t) => acc + t.amount, 0));
    const pendingAmount = round2(pendingItems.reduce((acc, t) => acc + t.amount, 0));
    const status: CardBillGroup['status'] =
      pendingItems.length === 0
        ? 'paid'
        : paidItems.length === 0
          ? 'pending'
          : 'partial';

    return {
      key: g.key,
      label: g.label,
      issuer: g.issuer,
      items: sortedItems,
      totalAmount,
      paidAmount,
      pendingAmount,
      totalCount: sortedItems.length,
      paidCount: paidItems.length,
      pendingCount: pendingItems.length,
      status,
    };
  });

  cardGroups.sort((a, b) => {
    // Pending/partial cards first, then alphabetical by label
    if (a.status !== 'paid' && b.status === 'paid') return -1;
    if (a.status === 'paid' && b.status !== 'paid') return 1;
    return a.label.localeCompare(b.label);
  });

  return { cardGroups, regularTransactions };
}

export const COMMON_CARD_BANKS = [
  'Caixa',
  'Nubank',
  'Inter',
  'Itaú',
  'Bradesco',
  'Santander',
  'C6',
  'Mercado Pago',
];
