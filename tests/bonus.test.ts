import { Op } from 'sequelize';

import { sequelize } from '../src/db';
import { BonusTransaction } from '../src/models/BonusTransaction';
import { User } from '../src/models/User';
import { expireAccruals, spendBonus } from '../src/services/bonus.service';

// ─── helpers ────────────────────────────────────────────────────────────────

async function createUser(name = 'Test User'): Promise<User> {
  return User.create({ name });
}

async function accrueBonus(
  userId: string,
  amount: number,
  expiresAt: Date | null = null,
): Promise<BonusTransaction> {
  return BonusTransaction.create({
    user_id: userId,
    type: 'accrual',
    amount,
    expires_at: expiresAt,
    request_id: null,
  });
}

async function countSpends(userId: string): Promise<number> {
  return BonusTransaction.count({ where: { user_id: userId, type: 'spend' } });
}

// ─── setup / teardown ───────────────────────────────────────────────────────

beforeAll(async () => {
  await sequelize.authenticate();
});

afterAll(async () => {
  await sequelize.close();
});

afterEach(async () => {
  await BonusTransaction.destroy({ where: {} });
  await User.destroy({ where: {} });
});

// ─── тесты ──────────────────────────────────────────────────────────────────

describe('1. Идемпотентность списания (duplicate requestId)', () => {
  it('повторный запрос с тем же requestId не создаёт второе списание', async () => {
    const user = await createUser();
    await accrueBonus(user.id, 100);

    const first = await spendBonus(user.id, 50, 'req-001');
    const second = await spendBonus(user.id, 50, 'req-001');

    expect(first).toEqual({ success: true, duplicated: false });
    expect(second).toEqual({ success: true, duplicated: true });

    // В БД должна быть ровно одна spend-транзакция
    expect(await countSpends(user.id)).toBe(1);
  });

  it('тот же requestId с другим amount возвращает 409', async () => {
    const user = await createUser();
    await accrueBonus(user.id, 100);

    await spendBonus(user.id, 50, 'req-002');

    await expect(spendBonus(user.id, 30, 'req-002')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('одинаковый requestId у разных пользователей — независимы', async () => {
    const user1 = await createUser('Alice');
    const user2 = await createUser('Bob');
    await accrueBonus(user1.id, 100);
    await accrueBonus(user2.id, 100);

    const r1 = await spendBonus(user1.id, 50, 'shared-req');
    const r2 = await spendBonus(user2.id, 50, 'shared-req');

    expect(r1.duplicated).toBe(false);
    expect(r2.duplicated).toBe(false);
    expect(await countSpends(user1.id)).toBe(1);
    expect(await countSpends(user2.id)).toBe(1);
  });
});

describe('2. Просроченные начисления не участвуют в балансе', () => {
  it('начисление с истёкшим expires_at не учитывается при списании', async () => {
    const user = await createUser();

    // Просроченное начисление
    const pastDate = new Date(Date.now() - 1000 * 60 * 60); // час назад
    await accrueBonus(user.id, 100, pastDate);

    // Активное начисление
    await accrueBonus(user.id, 50);

    // Должен пройти только spend на 50 (просроченные 100 не считаются)
    await expect(spendBonus(user.id, 51, 'req-expired-1')).rejects.toMatchObject({
      status: 400,
      message: 'Not enough bonus',
    });

    const result = await spendBonus(user.id, 50, 'req-expired-2');
    expect(result.success).toBe(true);
  });

  it('начисление с будущим expires_at учитывается нормально', async () => {
    const user = await createUser();

    const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24); // завтра
    await accrueBonus(user.id, 100, futureDate);

    const result = await spendBonus(user.id, 100, 'req-future');
    expect(result.success).toBe(true);
  });
});

describe('3. Конкурентные списания не уводят баланс в минус', () => {
  it('параллельные запросы не создают overspend', async () => {
    const user = await createUser();
    await accrueBonus(user.id, 100);

    // Запускаем 5 конкурентных попыток списать по 60 (только одна должна пройти)
    const results = await Promise.allSettled([
      spendBonus(user.id, 60, 'concurrent-1'),
      spendBonus(user.id, 60, 'concurrent-2'),
      spendBonus(user.id, 60, 'concurrent-3'),
      spendBonus(user.id, 60, 'concurrent-4'),
      spendBonus(user.id, 60, 'concurrent-5'),
    ]);

    const succeeded = results.filter(
      (r) => r.status === 'fulfilled' && r.value.success,
    );
    const failed = results.filter((r) => r.status === 'rejected');

    expect(succeeded.length).toBe(1);
    expect(failed.length).toBe(4);

    expect(await countSpends(user.id)).toBe(1);

    const spendTotal = await BonusTransaction.sum('amount', {
      where: { user_id: user.id, type: 'spend' },
    });
    expect(spendTotal).toBe(60);
    expect(100 - spendTotal).toBeGreaterThanOrEqual(0);
  });

  it('последовательные списания корректно опустошают баланс', async () => {
    const user = await createUser();
    await accrueBonus(user.id, 100);

    await spendBonus(user.id, 60, 'seq-1');
    await spendBonus(user.id, 40, 'seq-2');

    // Баланс = 0, следующая попытка должна упасть
    await expect(spendBonus(user.id, 1, 'seq-3')).rejects.toMatchObject({
      status: 400,
    });

    expect(await countSpends(user.id)).toBe(2);
  });
});

describe('4. Очередь: expireAccruals не создаёт дубли', () => {
  it('повторный вызов expireAccruals не создаёт дубли spend', async () => {
    const user = await createUser();

    const pastDate = new Date(Date.now() - 1000);
    const accrual = await accrueBonus(user.id, 100, pastDate);

    // Первый вызов — создаёт spend
    await expireAccruals();
    expect(await countSpends(user.id)).toBe(1);

    // Второй вызов — идемпотентен, дублей нет
    await expireAccruals();
    expect(await countSpends(user.id)).toBe(1);

    // Третий вызов — всё ещё один spend
    await expireAccruals();
    expect(await countSpends(user.id)).toBe(1);

    const spendTx = await BonusTransaction.findOne({
      where: { user_id: user.id, type: 'spend' },
    });
    expect(spendTx?.request_id).toBe(`expire:${accrual.id}`);
    expect(spendTx?.amount).toBe(100);
  });

  it('не просроченные начисления не трогаются', async () => {
    const user = await createUser();

    await accrueBonus(user.id, 50, new Date(Date.now() + 1000 * 60 * 60));

    await expireAccruals();

    expect(await countSpends(user.id)).toBe(0);
  });

  it('несколько просроченных начислений — каждое списывается ровно один раз', async () => {
    const user = await createUser();
    const past = new Date(Date.now() - 1000);

    const a1 = await accrueBonus(user.id, 100, past);
    const a2 = await accrueBonus(user.id, 200, past);
    await accrueBonus(user.id, 300);

    // Параллельный двойной вызов — имитирует двух воркеров
    await Promise.all([expireAccruals(), expireAccruals()]);

    expect(await countSpends(user.id)).toBe(2);

    const spends = await BonusTransaction.findAll({
      where: { user_id: user.id, type: 'spend' },
      order: [['amount', 'ASC']],
    });

    const requestIds = spends.map((s) => s.request_id);
    expect(requestIds).toContain(`expire:${a1.id}`);
    expect(requestIds).toContain(`expire:${a2.id}`);
  });
});