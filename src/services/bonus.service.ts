import { sequelize } from '../db';
import { BonusTransaction } from '../models/BonusTransaction';
import { Op, UniqueConstraintError } from 'sequelize';

type AppError = Error & { status?: number };

function createAppError(message: string, status: number): AppError {
  const error = new Error(message) as AppError;
  error.status = status;
  return error;
}

export async function getUserBalance(userId: string): Promise<number> {
  const accruals = await BonusTransaction.findAll({
    where: {
      user_id: userId,
      type: 'accrual',
			[Op.or]:[
				{ expires_at: null},
				{ expires_at: { [Op.gt]: new Date() } },
			],
    },
  });

	const spends = await BonusTransaction.findAll({
		where:{
			user_id: userId,
			type: 'spend'
		},
	});

	const totalAccrued = accruals.reduce((sum, tx) => sum + tx.amount, 0);
	const totalSpent = spends.reduce((sum, tx) => sum + tx.amount, 0);

	return totalAccrued - totalSpent;
}

export interface SpendResult {
	success: boolean;
	duplicated: boolean;
}

export async function spendBonus(userId: string, amount: number, requestId: string): Promise<SpendResult> {

	const result = await sequelize.transaction(async (t) => {
		await sequelize.query(
			`SELECT pg_advisory_xact_lock(abs(hashtext(:userId)))`,
			{replacements: {userId}, transaction: t},
		);

		const existing = await BonusTransaction.findOne({
			where: { user_id: userId, request_id: requestId, type: 'spend' },
			transaction: t,
		});

		if (existing) {
			if (existing.amount !== amount){
				throw createAppError('Amount mismatch', 409);
			}
			return { success: true, duplicated: true };
		}

		const accruals = await BonusTransaction.findAll({
			where: {
				user_id: userId,
				type: 'accrual',
				[Op.or]:[
				{ expires_at: null},
				{ expires_at: { [Op.gt]: new Date() } },
			],
			},
			transaction: t,
		});

		const spends = await BonusTransaction.findAll({
			where:{ user_id: userId, type: 'spend' },
			transaction: t,
		});

		const totalSpent = spends.reduce((sum, tx) => sum + tx.amount, 0);
		const totalAccrued = accruals.reduce((sum, tx) => sum + tx.amount, 0);
		const balance = totalAccrued - totalSpent;

		if (balance < amount) {
			throw createAppError('Not enough bonus', 400);
		}

		await BonusTransaction.create({
			user_id: userId,
			type: 'spend',
			amount,
			expires_at: null,
			request_id: requestId,}, 
			{transaction: t},
		);

		return { success: true, duplicated: false };
	});
	return result;
}

export async function expireAccruals(): Promise<void> {
	const expiredAccruals = await BonusTransaction.findAll({
		where: {
			type: 'accrual',
			expires_at: { [Op.lt]: new Date() },
		},
	});

	for (const accrual of expiredAccruals) {
		const expireRequestId = `expire:${accrual.id}`;
		const alreadyExpired = await BonusTransaction.findOne({
			where: { user_id: accrual.user_id, request_id: expireRequestId, type: 'spend' },
		});

		if (alreadyExpired){
			continue;
		}

		try {
			await sequelize.transaction(async (t)=>{
				await sequelize.query(
					`SELECT pg_advisory_xact_lock(abs(hashtext(:userId)))`,
					{replacements: {userId: accrual.user_id}, transaction: t},
				);

				const doubleCheck = await BonusTransaction.findOne({
					where: { user_id: accrual.user_id, request_id: expireRequestId, type: 'spend' },
					transaction: t,
				});

				if (doubleCheck) return;

        await BonusTransaction.create(
          {
            user_id: accrual.user_id,
            type: 'spend',
            amount: accrual.amount,
            expires_at: null,
            request_id: expireRequestId,
          },
          { transaction: t },
        );
      });
    } catch (err) {
      if (err instanceof UniqueConstraintError) {
        continue;
      }
      throw err;
    }
  }
}