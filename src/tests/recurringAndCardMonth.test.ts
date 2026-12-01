import { describe, expect, it } from 'vitest';
import {
  buildMonthlyCardStatement,
  formatMonthLabelBR,
  shiftMonthISO,
} from '../components/InstallmentsTabPanel';
import { createInMemoryTestDatabase } from '../db/client';
import {
  createRecurringRule,
  createTransaction,
  generateMonthlyRecurringTransactions,
  listAccounts,
  listTransactions,
  markTransactionsPaid,
  processDueRecurringTransactions,
  toggleTransactionStatus,
} from '../repositories/financeRepo';

describe('Baixa automática de gastos fixos no vencimento + Fatura mensal na aba Cartão', () => {
  it('lança e desconta automaticamente gastos fixos no dia do vencimento (hoje) mantendo futuros como previstos', async () => {
    const db = await createInMemoryTestDatabase();

    // Saldo inicial de R$ 2.000 via receita realizada
    await createTransaction(db, {
      account_id: 'acc_principal',
      category_id: 'cat_salario',
      type: 'income',
      source_type: 'salario',
      description: 'Saldo Base',
      amount: 2000,
      date: '2026-12-01',
      status: 'realized',
    });

    // Gasto fixo com vencimento HOJE (dia 1)
    await createRecurringRule(db, {
      account_id: 'acc_principal',
      category_id: 'cat_moradia',
      type: 'expense',
      description: 'Aluguel',
      amount: 850,
      day_of_month: 1,
    });

    // Gasto fixo futuro (dia 15)
    await createRecurringRule(db, {
      account_id: 'acc_principal',
      category_id: 'cat_moradia',
      type: 'expense',
      description: 'Internet',
      amount: 120,
      day_of_month: 15,
    });

    // Processa no dia 01/12/2026
    const res1 = await processDueRecurringTransactions(db, '2026-12-01', {
      ignoreLocalOverrides: true,
    });
    expect(res1.createdRealized).toBe(1);
    expect(res1.createdPlanned).toBe(1);
    expect(res1.settledExisting).toBe(0);

    const accountsDay1 = await listAccounts(db);
    const principalDay1 = accountsDay1.find((a) => a.id === 'acc_principal')!;
    // Aluguel (850) já descontado no dia 1! Internet (dia 15) ainda prevista.
    expect(principalDay1.current_balance).toBe(1150);

    const txsDay1 = await listTransactions(db, { month: '2026-12' });
    const aluguel = txsDay1.find((t) => t.description === 'Aluguel')!;
    const internet = txsDay1.find((t) => t.description === 'Internet')!;
    expect(aluguel.status).toBe('realized');
    expect(internet.status).toBe('planned');

    // Rodar de novo no mesmo dia é idempotente (não duplica nem altera)
    const resRepeat = await processDueRecurringTransactions(db, '2026-12-01', {
      ignoreLocalOverrides: true,
    });
    expect(resRepeat.totalChanged).toBe(0);
    expect(resRepeat.skipped).toBe(2);

    // Quando chega o dia 15/12/2026, a Internet que estava prevista é promovida automaticamente para 'realized'
    const resDay15 = await processDueRecurringTransactions(db, '2026-12-15', {
      ignoreLocalOverrides: true,
    });
    expect(resDay15.settledExisting).toBe(1);
    expect(resDay15.createdRealized).toBe(0);

    const accountsDay15 = await listAccounts(db);
    expect(accountsDay15.find((a) => a.id === 'acc_principal')!.current_balance).toBe(1030);

    await db.close();
  });

  it('promove lançamento fixo previamente gerado como planned quando chega o dia do vencimento', async () => {
    const db = await createInMemoryTestDatabase();

    await createRecurringRule(db, {
      account_id: 'acc_principal',
      category_id: 'cat_saude',
      type: 'expense',
      description: 'Academia',
      amount: 119.9,
      day_of_month: 1,
    });

    // Gerado antecipadamente como 'planned'
    await generateMonthlyRecurringTransactions(db, '2026-12');
    const before = await listTransactions(db, { month: '2026-12' });
    expect(before[0].status).toBe('planned');

    // No dia 01/12, processDueRecurringTransactions desconta automaticamente
    const settled = await processDueRecurringTransactions(db, '2026-12-01', {
      ignoreLocalOverrides: true,
    });
    expect(settled.settledExisting).toBe(1);

    const after = await listTransactions(db, { month: '2026-12' });
    expect(after[0].status).toBe('realized');

    // Toggle manual funciona normalmente
    await toggleTransactionStatus(db, after[0].id);
    const toggled = await listTransactions(db, { month: '2026-12' });
    expect(toggled[0].status).toBe('planned');

    await db.close();
  });

  it('filtra na aba Cartão somente o mês selecionado, exibindo inclusive itens já pagos naquele mês', async () => {
    const db = await createInMemoryTestDatabase();

    // Compra 3x começando em Nov/2026 -> gera 2026-11 (1/3), 2026-12 (2/3), 2027-01 (3/3)
    await createTransaction(db, {
      account_id: 'acc_principal',
      category_id: null,
      type: 'expense',
      source_type: 'outros',
      description: 'Tênis Corrida',
      amount: 300,
      date: '2026-11-10',
      status: 'realized',
      installments: 3,
      notes: '[Cartão: Nubank]',
    });

    // Compra 1x somente em Dez/2026 já paga
    await createTransaction(db, {
      account_id: 'acc_principal',
      category_id: null,
      type: 'expense',
      source_type: 'outros',
      description: 'Presente Natal',
      amount: 180,
      date: '2026-12-05',
      status: 'realized',
      installments: 1,
      force_installment_group: true,
      notes: '[Cartão: Inter]',
    });

    // Pagar a parcela de Dezembro (2/3) do Tênis também -> Dezembro fica 100% quitado!
    const allBefore = await listTransactions(db);
    const decTennis = allBefore.find(
      (t) => t.date.startsWith('2026-12') && t.description.includes('Tênis'),
    )!;
    const paidCount = await markTransactionsPaid(db, [decTennis.id]);
    expect(paidCount).toBe(1);

    const allTxs = await listTransactions(db);

    // Visualizar SOMENTE 2026-12 (tudo pago!)
    const decStatement = buildMonthlyCardStatement(allTxs, '2026-12');
    expect(decStatement.totalCount).toBe(2);
    expect(decStatement.paidCount).toBe(2);
    expect(decStatement.pendingCount).toBe(0);
    expect(decStatement.isFullyPaid).toBe(true);
    expect(decStatement.totalAmount).toBe(280);
    expect(decStatement.paidAmount).toBe(280);
    expect(decStatement.pendingAmount).toBe(0);
    expect(decStatement.issuers).toEqual(['Inter', 'Nubank']);
    expect(decStatement.items.map((i) => i.title)).toEqual(['Presente Natal', 'Tênis Corrida']);

    // Filtro por emissor no mês
    const onlyInter = buildMonthlyCardStatement(allTxs, '2026-12', { issuer: 'Inter' });
    expect(onlyInter.items).toHaveLength(1);
    expect(onlyInter.totalAmount).toBe(180);

    // Filtro "A pagar" em mês quitado retorna vazio, mas total pago continua visível
    const decPendingOnly = buildMonthlyCardStatement(allTxs, '2026-12', { status: 'pending' });
    expect(decPendingOnly.items).toHaveLength(0);
    expect(decPendingOnly.paidCount).toBe(2);

    // Visualizar SOMENTE 2027-01 -> mostra apenas a parcela 3/3 do Tênis (em aberto)
    const janStatement = buildMonthlyCardStatement(allTxs, '2027-01');
    expect(janStatement.totalCount).toBe(1);
    expect(janStatement.pendingCount).toBe(1);
    expect(janStatement.isFullyPaid).toBe(false);
    expect(janStatement.items[0].installmentNumber).toBe(3);
    expect(janStatement.items[0].installmentTotal).toBe(3);

    // Helpers de formatação e navegação de mês
    expect(formatMonthLabelBR('2026-12')).toBe('Dezembro de 2026');
    expect(shiftMonthISO('2026-12', 1)).toBe('2027-01');
    expect(shiftMonthISO('2026-01', -1)).toBe('2025-12');

    await db.close();
  });
});
