'use strict'

const {normalizeAddress} = require('../monitor/address-store');

const ERC20_TRANSFER_SELECTOR = 'a9059cbb';
const ERC20_BALANCE_OF_SELECTOR = '70a08231';

class WalletController {
	constructor(options) {
		this.rpc = options.rpc;
		this.ledger = options.ledger;
		this.from = normalizeAddress(options.from);
		this.confirmations = options.confirmations;
		this.allowedChainIds = new Set(options.allowedChainIds);
		this.withdrawalAllowlist = new Set(options.withdrawalAllowlist.map(normalizeAddress));
		this.assetLimits = options.assetLimits;
		this.queue = Promise.resolve();
		this.broadcasting = new Set();
	}

	async status() {
		let chainId = null;
		if (this.rpc.isConnected())
			chainId = await this._chainId();
		return {
			connected: this.rpc.isConnected(),
			chainId,
			from: this.from,
			confirmations: this.confirmations,
			allowedChainIds: Array.from(this.allowedChainIds),
			withdrawalDestinations: this.withdrawalAllowlist.size,
			assetLimits: this.assetLimits,
		};
	}

	processBlock(block) {
		const task = this.queue.then(() => this._processBlock(block));
		this.queue = task.catch(() => {});
		return task;
	}

	async _processBlock(block) {
		await this._assertAllowedChain();
		for (const activity of block.activities || []) {
			if (activity.direction !== 'in' || normalizeAddress(activity.to) !== this.from)
				continue;
			this.ledger.recordDeposit({
				asset: activity.type === 'erc20' ? normalizeAddress(activity.token) : 'native',
				txHash: activity.hash,
				logIndex: activity.logIndex,
				from: normalizeAddress(activity.from),
				to: this.from,
				amountRaw: activity.amount,
				blockNumber: block.number,
				blockHash: block.hash,
			});
		}

		for (const deposit of this.ledger.listDeposits().filter(item => item.status === 'pending')) {
			const confirmations = Math.max(block.number - deposit.blockNumber + 1, 0);
			if (confirmations < this.confirmations) {
				if (confirmations !== deposit.confirmations)
					this.ledger.updateDeposit(deposit.id, {confirmations});
				continue;
			}
			const receipt = await this.rpc.request('eth_getTransactionReceipt', [deposit.txHash]);
			const canonical = receipt && receipt.blockHash &&
				receipt.blockHash.toLowerCase() === deposit.blockHash.toLowerCase() && receipt.status !== '0x0';
			this.ledger.updateDeposit(deposit.id, {
				confirmations,
				status: canonical ? 'confirmed' : 'orphaned',
			});
		}
		this.ledger.updateSyncState(block);
	}

	async createWithdrawal(input) {
		const idempotencyKey = validateIdempotencyKey(input.idempotencyKey);
		const to = normalizeAddress(input.to);
		const asset = input.token ? normalizeAddress(input.token) : 'native';
		const amountRaw = validateAmount(input.amountRaw);
		if (!this.withdrawalAllowlist.has(to))
			throw new Error('Withdrawal destination is not allowlisted.');
		const limit = this.assetLimits[asset];
		if (!limit)
			throw new Error(`Withdrawals are not enabled for asset ${asset}.`);
		if (BigInt(amountRaw) > BigInt(limit))
			throw new Error(`Withdrawal exceeds the configured raw-unit limit for ${asset}.`);

		const chainId = await this._assertSignerAndChain();
		const transaction = await this._buildTransaction({asset, to, amountRaw});
		return this.ledger.createWithdrawal({
			idempotencyKey,
			asset,
			from: this.from,
			to,
			amountRaw,
			chainId,
			transaction,
		});
	}

	async broadcastWithdrawal(id, confirmation) {
		if (confirmation !== 'BROADCAST')
			throw new Error('Type BROADCAST to confirm this withdrawal.');
		if (this.broadcasting.has(id))
			throw new Error('Withdrawal broadcast is already in progress.');
		this.broadcasting.add(id);
		try {
			return await this._broadcastWithdrawal(id);
		} finally {
			this.broadcasting.delete(id);
		}
	}

	async _broadcastWithdrawal(id) {
		const withdrawal = this.ledger.getWithdrawal(id);
		if (!withdrawal)
			throw new Error(`Unknown withdrawal: ${id}`);
		if (withdrawal.status !== 'planned')
			throw new Error(`Withdrawal cannot be broadcast from status ${withdrawal.status}.`);
		const chainId = await this._assertSignerAndChain();
		if (chainId !== withdrawal.chainId)
			throw new Error('Connected chain changed after the withdrawal was planned.');

		this.ledger.updateWithdrawal(id, {status: 'broadcasting', error: null});
		try {
			const hash = await this.rpc.request('eth_sendTransaction', [withdrawal.transaction]);
			if (!/^0x[a-f0-9]{64}$/i.test(hash || ''))
				throw new Error('Signer RPC returned an invalid transaction hash.');
			return this.ledger.updateWithdrawal(id, {status: 'broadcast', txHash: hash});
		} catch (err) {
			this.ledger.updateWithdrawal(id, {status: 'failed', error: err.message});
			throw err;
		}
	}

	async _assertSignerAndChain() {
		if (!this.rpc.isConnected())
			throw new Error('Ethereum RPC is not connected.');
		const [chainId, accounts] = await Promise.all([
			this._assertAllowedChain(),
			this.rpc.request('eth_accounts'),
		]);
		if (!Array.isArray(accounts) || !accounts.some(account => normalizeAddress(account) === this.from))
			throw new Error(`Ethereum RPC does not expose the configured signer ${this.from}.`);
		return chainId;
	}

	async _buildTransaction(input) {
		const amount = BigInt(input.amountRaw);
		const transaction = input.asset === 'native' ? {
			from: this.from,
			to: input.to,
			value: toQuantity(amount),
		} : {
			from: this.from,
			to: input.asset,
			value: '0x0',
			data: encodeErc20Transfer(input.to, amount),
		};

		if (input.asset === 'native') {
			const [balanceHex, gasPriceHex] = await Promise.all([
				this.rpc.request('eth_getBalance', [this.from, 'latest']),
				this.rpc.request('eth_gasPrice'),
			]);
			const gasHex = await this.rpc.request('eth_estimateGas', [transaction]);
			const required = amount + BigInt(gasHex) * BigInt(gasPriceHex);
			if (BigInt(balanceHex) < required)
				throw new Error('Main wallet does not have enough native balance for the withdrawal and estimated gas.');
			transaction.gas = gasHex;
		} else {
			const balanceHex = await this.rpc.request('eth_call', [{
				to: input.asset,
				data: encodeErc20BalanceOf(this.from),
			}, 'latest']);
			if (BigInt(balanceHex) < amount)
				throw new Error('Main wallet does not have enough ERC-20 balance for this withdrawal.');
			transaction.gas = await this.rpc.request('eth_estimateGas', [transaction]);
		}
		return transaction;
	}

	async _chainId() {
		return Number.parseInt(await this.rpc.request('eth_chainId'), 16);
	}

	async _assertAllowedChain() {
		if (!this.rpc.isConnected())
			throw new Error('Ethereum RPC is not connected.');
		const chainId = await this._chainId();
		if (!this.allowedChainIds.has(chainId))
			throw new Error(`Chain ID ${chainId} is not allowed for this wallet service.`);
		return chainId;
	}
}

function validateIdempotencyKey(value) {
	if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(value))
		throw new Error('Idempotency-Key must contain 8-128 letters, numbers, dots, underscores, colons, or hyphens.');
	return value;
}

function validateAmount(value) {
	if (typeof value !== 'string' || !/^\d+$/.test(value) || BigInt(value) <= 0n)
		throw new Error('amountRaw must be a positive decimal integer.');
	return value;
}

function encodeErc20Transfer(to, amount) {
	return `0x${ERC20_TRANSFER_SELECTOR}${padAddress(to)}${padUint(amount)}`;
}

function encodeErc20BalanceOf(address) {
	return `0x${ERC20_BALANCE_OF_SELECTOR}${padAddress(address)}`;
}

function padAddress(address) {
	return normalizeAddress(address).slice(2).padStart(64, '0');
}

function padUint(value) {
	return value.toString(16).padStart(64, '0');
}

function toQuantity(value) {
	return `0x${value.toString(16)}`;
}

module.exports = {
	WalletController,
	encodeErc20BalanceOf,
	encodeErc20Transfer,
	validateAmount,
	validateIdempotencyKey,
};
