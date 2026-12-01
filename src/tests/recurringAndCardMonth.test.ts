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
  getMonthlyFinanceSummary,
  listAccounts,
  listTransactions,
  markNextInstallmentPaid,
  markTransactionsPaid,
  processDueRecurringTransactions,
  reconcileAdvancedInstallments,
  setTransactionPaymentDate,
  toggleTransactionStatus,
} from '../repositories/financeRepo';
import {
  groupMonthTransactionsByCard,
  isAdvancedInstallment,
} from '../services/cardGrouping';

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

  it('move parcela adiantada para o mês em que foi paga preservando vencimento original e reconcilia parcelas já adiantadas', async () => {
    const db = await createInMemoryTestDatabase();

    // Compra 3x começando em Dez/2026: 1/3 (2026-12), 2/3 (2027-01), 3/3 (2027-02)
    await createTransaction(db, {
      account_id: 'acc_principal',
      category_id: null,
      type: 'expense',
      source_type: 'outros',
      description: 'Celular Novo',
      amount: 600,
      date: '2026-12-10',
      status: 'realized',
      installments: 3,
      notes: '[Cartão: Caixa]',
    });

    const initialTxs = await listTransactions(db);
    const groupId = initialTxs[0].installment_group_id!;

    // Usuário adianta a parcela 2/3 (que vencia em 2027-01-10) pagando em 2026-12-01
    const advanced = await markNextInstallmentPaid(db, groupId, {
      paymentDateISO: '2026-12-01',
    });
    expect(advanced).not.toBeNull();
    expect(advanced!.date).toBe('2026-12-01');
    expect(advanced!.due_date).toBe('2027-01-10');
    expect(isAdvancedInstallment(advanced!)).toBe(true);

    // Ela agora aparece na fatura e no financeiro de Dezembro/2026!
    const allAfterAdvance = await listTransactions(db);
    const decStmt = buildMonthlyCardStatement(allAfterAdvance, '2026-12');
    expect(decStmt.totalCount).toBe(2);
    expect(decStmt.paidAmount).toBe(400);

    const decSummary = await getMonthlyFinanceSummary(db, '2026-12');
    expect(decSummary.realizedExpense).toBe(400);

    // Desmarcar volta para o mês de vencimento original (2027-01-10)
    await toggleTransactionStatus(db, advanced!.id, { paymentDateISO: '2026-12-01' });
    const afterUndo = (await listTransactions(db)).find((t) => t.id === advanced!.id)!;
    expect(afterUndo.status).toBe('planned');
    expect(afterUndo.date).toBe('2027-01-10');

    // Simula parcela 3/3 que foi marcada como paga anteriormente (antes da v0.6.2) ficando presa em 2027-02-10
    const p3 = (await listTransactions(db)).find((t) => t.installment_number === 3)!;
    await db.execute(
      `UPDATE transactions SET status = 'realized', updated_at = '2026-11-28T15:00:00.000Z' WHERE id = ?`,
      [p3.id],
    );

    // Reconciliação traz automaticamente para o mês em que foi paga (2026-11-28)
    const movedCount = await reconcileAdvancedInstallments(db, '2026-12-01');
    expect(movedCount).toBe(1);
    const p3Reconciled = (await listTransactions(db)).find((t) => t.id === p3.id)!;
    expect(p3Reconciled.date).toBe('2026-11-28');
    expect(p3Reconciled.due_date).toBe('2027-02-10');

    // Usuário também pode escolher manualmente o mês pago de qualquer parcela
    await setTransactionPaymentDate(db, p3.id, '2026-12-01');
    const p3Custom = (await listTransactions(db)).find((t) => t.id === p3.id)!;
    expect(p3Custom.date).toBe('2026-12-01');
    expect(p3Custom.due_date).toBe('2027-02-10');

    await db.close();
  });

  it('agrupa despesas de cartão por banco (ex.: Cartão (Caixa)) sem misturar com lançamentos comuns', async () => {
    const db = await createInMemoryTestDatabase();

    // 2 compras no Cartão Caixa (1 paga, 1 pendente)
    await createTransaction(db, {
      account_id: 'acc_principal',
      type: 'expense',
      description: 'Supermercado',
      amount: 250,
      date: '2026-12-02',
      status: 'realized',
      installments: 1,
      force_installment_group: true,
      notes: '[Cartão: Caixa]',
    });
    await createTransaction(db, {
      account_id: 'acc_principal',
      type: 'expense',
      description: 'Farmácia',
      amount: 80,
      date: '2026-12-05',
      status: 'planned',
      installments: 1,
      force_installment_group: true,
      notes: '[Cartão: Caixa]',
    });

    // 1 compra no Cartão Nubank já paga
    await createTransaction(db, {
      account_id: 'acc_principal',
      type: 'expense',
      description: 'Streaming',
      amount: 45,
      date: '2026-12-03',
      status: 'realized',
      installments: 1,
      force_installment_group: true,
      notes: '[Cartão: Nubank]',
    });

    // Despesa comum mencionando "Caixa" (PIX normal) NÃO deve entrar no grupo Cartão (Caixa)
    await createTransaction(db, {
      account_id: 'acc_principal',
      type: 'expense',
      description: 'Pix Caixa Econômica',
      amount: 100,
      date: '2026-12-01',
      status: 'realized',
    });

    const decTxs = await listTransactions(db, { month: '2026-12' });
    const grouped = groupMonthTransactionsByCard(decTxs);

    expect(grouped.cardGroups).toHaveLength(2);
    expect(grouped.regularTransactions).toHaveLength(1);
    expect(grouped.regularTransactions[0].description).toBe('Pix Caixa Econômica');

    const caixa = grouped.cardGroups.find((g) => g.label === 'Cartão (Caixa)')!;
    expect(caixa.totalCount).toBe(2);
    expect(caixa.totalAmount).toBe(330);
    expect(caixa.paidAmount).toBe(250);
    expect(caixa.pendingAmount).toBe(80);
    expect(caixa.status).toBe('partial');

    const nubank = grouped.cardGroups.find((g) => g.label === 'Cartão (Nubank)')!;
    expect(nubank.totalCount).toBe(1);
    expect(nubank.totalAmount).toBe(45);
    expect(nubank.status).toBe('paid');

    await db.close();
  });
});
